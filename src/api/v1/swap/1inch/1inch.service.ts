import {
  BadRequestException,
  InternalServerErrorException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InchSwapQuoteDto } from '../dto/swapQuote';
import {
  ChainId,
  SupportedWalletChain,
  swapProvider,
} from '../../common/enums/chain.enum';
import { SwapOrderStatus } from '../../common/enums/order.enum';
import { SwapOrderService } from '../../swapOrders/swapOrders.service';
import axios, { AxiosRequestConfig } from 'axios';
import { FusionOrderDto } from '../dto/fusionOrder';
import { FusionPermit2PrepareDto } from '../dto/fusionPermit2.dto';
import { SubmitOrderDto } from '../dto/submitOrder';
import { FusionPlusSwapQuoteDto } from '../dto/fusionPlusSwapQuote';
import { FusionPlusOrderDto } from '../dto/fusionPlusOrder';
import { ethers } from 'ethers';
import {
  HashLock,
  MerkleLeaf,
  SDK,
  OrderStatus as SDKOrderStatus,
} from '@1inch/cross-chain-sdk';
import { InchOrderStatusDto } from '../dto/1inchsOrderStatus';
import {
  decryptFusionSecretState,
  encryptFusionSecretState,
  encryptFusionSecrets,
  isFusionSecretStateEnvelope,
} from '../../common/utils/encryption.util';
import { RedisService } from '../../redis/redis.service';
import * as crypto from 'crypto';
import { CancelFusionOrderDto } from '../dto/cancelFusionOrder';
import { FirebaseNotificationService } from '../../notification/firebase/notification.service';
import { NotificationDto } from '../../notification/dto/notification.dto';
import {
  getProviderHttpTimeoutMs,
  withProviderControls,
} from '../../common/utils/retry.util';
import { createProviderBadRequestException } from '../../common/utils/provider-error.util';
import {
  getOneInchAllowedHosts,
  validateProviderUrl,
} from '../../common/config/provider-url.config';
import {
  assertWalletAddressMatches,
  getVerifiedWalletAddressFromWallet,
  resolveWalletChain,
  type Wallet,
  withExplicitVerifiedWalletAddress,
} from '../../common/helpers/requestWallet';
import { ExhaustedOrderService } from '../../swapOrders/exhaustedOrder.service';
import { PortfolioService } from '../../portfolio/portfolio.service';
import {
  OneInchUrls,
  resolveOneInchUrls,
} from '../../common/config/one-inch-url.config';
import { ProviderService } from '../../provider/provider.service';
import { ETH_ERC20_ABI } from '../../common/abi/eth';
import {
  ERC20_APPROVE_ABI,
  NATIVE_TOKEN_ADDRESS,
  PERMIT2_ABI,
  PERMIT2_ADDRESS,
  PERMIT2_SPENDER,
  PermitSingleValues,
  buildPermitSingleTypedData,
  encodePermit2Permit,
  verifyPermit2Signature,
} from './permit2';
import {
  Eip2612Values,
  buildEip2612TypedData,
  encodeEip2612Permit,
  readEip2612Domain,
  readEip2612Nonce,
  verifyEip2612Signature,
} from './eip2612';

const EIP2612_VALIDITY_SEC = 30n * 60n;
const EIP2612_MAX_VALIDITY_SEC = 60n * 60n;
const PERMIT2_VALIDITY_SEC = 30n * 60n;
const PERMIT2_MIN_REMAINING_SEC = 10n * 60n;

interface RedisOrderSecretState {
  secrets: string[];
  secretHashes: string[];
  hashLock: any;
  submittedIdx: number[];
}

interface ParsedRedisOrderSecretState {
  state: RedisOrderSecretState;
  isPlaintext: boolean;
}

const SECRET_POLL_INTERVAL_MS = 10_000;
const SECRET_POLL_RETRY_STEP_MS = 10_000;
const SECRET_POLL_MAX_RETRY_DELAY_MS = 5 * 60 * 1000;
const SECRET_POLL_MAX_RESCHEDULES = 8;
const PENDING_RECOVERY_WINDOW_MS = 2 * 60 * 60 * 1000;
const DEFAULT_FUSION_SECRET_STATE_TTL_SECONDS = 2 * 60 * 60;

const SECRET_SUBMIT_ORDER_STATUSES: ReadonlySet<SDKOrderStatus> = new Set([
  SDKOrderStatus.Pending,
]);

const FINAL_ORDER_STATUSES: ReadonlySet<SDKOrderStatus> = new Set([
  SDKOrderStatus.Executed,
  SDKOrderStatus.Expired,
  SDKOrderStatus.Cancelled,
  SDKOrderStatus.Refunded,
]);

@Injectable()
export class InchService implements OnModuleInit {
  private readonly logger = new Logger(InchService.name);
  private readonly sdk: SDK;
  private readonly oneInchUrls = resolveOneInchUrls(process.env);
  private readonly oneInchAllowedHosts = getOneInchAllowedHosts();
  private readonly activeSecretPollers = new Map<string, NodeJS.Timeout>();
  private readonly secretPollReschedules = new Map<string, number>();
  private readonly sourceRefreshTriggered = new Set<string>();

  private isRecoveringPendingOrders = false;

  constructor(
    private readonly swapOrderService: SwapOrderService,
    private readonly redisService: RedisService,
    private readonly firebaseNotificationService: FirebaseNotificationService,
    private readonly exhaustedOrderService: ExhaustedOrderService,
    private readonly portfolioService: PortfolioService,
    private readonly providerService: ProviderService,
  ) {
    this.sdk = new SDK({
      url: validateProviderUrl(this.oneInchUrls.fusionPlusSdk, {
        source: 'INCH_FUSION_PLUS_SDK_URL',
        allowedHosts: this.oneInchAllowedHosts,
      }),
      authKey: process.env.INCH_API_KEY,
    });
  }

  async onModuleInit(): Promise<void> {
    await this.recoverPendingFusionPlusOrders();
  }

  private async getSecretState(key: string): Promise<{
    secrets: string[];
    secretHashes: string[];
    hashLock: any;
    submittedIdx: Set<number>;
  } | null> {
    const rawStr = await this.redisService.getKey(`fusion_secrets:${key}`);
    if (!rawStr) return null;

    const parsed = this.parseSecretState(rawStr);
    if (!parsed) {
      return null;
    }

    const secretState = this.normalizeSecretState(parsed.state);

    if (parsed.isPlaintext) {
      await this.setSecretState(key, secretState);
    }

    return secretState;
  }

  private async setSecretState(key: string, state: any): Promise<void> {
    const dataToSave: RedisOrderSecretState = {
      secrets: state.secrets,
      secretHashes: state.secretHashes,
      hashLock: state.hashLock,
      submittedIdx: Array.from(state.submittedIdx),
    };
    await this.redisService.setKey(
      `fusion_secrets:${key}`,
      encryptFusionSecretState(dataToSave),
      this.getSecretStateTtlSeconds(),
    );
  }

  private async delSecretState(key: string): Promise<void> {
    await this.redisService.delKey(`fusion_secrets:${key}`);
  }

  private parseSecretState(rawStr: string): ParsedRedisOrderSecretState | null {
    try {
      const parsed = JSON.parse(rawStr);

      if (isFusionSecretStateEnvelope(parsed)) {
        return {
          state: decryptFusionSecretState(rawStr) as RedisOrderSecretState,
          isPlaintext: false,
        };
      }

      return {
        state: parsed as RedisOrderSecretState,
        isPlaintext: true,
      };
    } catch {
      return null;
    }
  }

  private normalizeSecretState(state: RedisOrderSecretState): {
    secrets: string[];
    secretHashes: string[];
    hashLock: any;
    submittedIdx: Set<number>;
  } {
    return {
      ...state,
      submittedIdx: new Set(state.submittedIdx || []),
    };
  }

  private withProviderAxiosConfig(
    config: AxiosRequestConfig,
  ): AxiosRequestConfig {
    return {
      ...config,
      timeout: config.timeout ?? getProviderHttpTimeoutMs(),
    };
  }

  private getOneInchBaseUrl(envName: string): string {
    const urlKeyByEnvName: Record<string, keyof OneInchUrls> = {
      QUOTER_BASE: 'quoter',
      FUSION_PLUS_QUOTER_BASE: 'fusionPlusQuoter',
      INCH_RELAYER_BASE: 'relayer',
      FUSION_PLUS_RELAYER_BASE: 'fusionPlusRelayer',
      INCH_ORDER_BASE: 'orders',
      FUSION_PLUS_ORDER_BASE: 'fusionPlusOrders',
    };
    const urlKey = urlKeyByEnvName[envName];
    const currentUrls = resolveOneInchUrls(process.env);
    const rawUrl = urlKey ? currentUrls[urlKey] : process.env[envName];
    return validateProviderUrl(rawUrl, {
      source: envName,
      allowedHosts: this.oneInchAllowedHosts,
    });
  }

  private validateOneInchProviderUrl(url: string): string {
    return validateProviderUrl(url, {
      source: 'INCH_PROVIDER_URL',
      allowedHosts: this.oneInchAllowedHosts,
    });
  }

  private buildOneInchUrl(envName: string, path: string): string {
    const baseUrl = this.getOneInchBaseUrl(envName);
    return `${baseUrl}/${path.replace(/^\//, '')}`;
  }

  private async providerGet<T = any>(
    url: string,
    config: AxiosRequestConfig,
  ): Promise<T> {
    const safeUrl = this.validateOneInchProviderUrl(url);
    const response = await withProviderControls('1inch:http:get', () =>
      axios.get<T>(safeUrl, this.withProviderAxiosConfig(config)),
    );
    return response.data;
  }

  private async providerPost<T = any>(
    url: string,
    body: unknown,
    config: AxiosRequestConfig,
  ): Promise<T> {
    const safeUrl = this.validateOneInchProviderUrl(url);
    const response = await withProviderControls('1inch:http:post', () =>
      axios.post<T>(safeUrl, body, this.withProviderAxiosConfig(config)),
    );
    return response.data;
  }

  async getSwapQuote(swapQuote: InchSwapQuoteDto, requestedWallet?: Wallet) {
    const verifiedSwapQuote = requestedWallet
      ? withExplicitVerifiedWalletAddress(
          swapQuote,
          requestedWallet,
          'walletAddress',
          SupportedWalletChain.multi,
        )
      : swapQuote;
    const { tokenIn, tokenOut, amount, walletAddress, chain } =
      verifiedSwapQuote;
    const url = this.buildOneInchUrl(
      'QUOTER_BASE',
      `${ChainId[chain]}/quote/receive`,
    );
    const config: AxiosRequestConfig = {
      headers: { Authorization: `Bearer ${process.env.INCH_API_KEY}` },
      params: {
        walletAddress,
        amount,
        toTokenAddress: tokenOut,
        fromTokenAddress: tokenIn,
        enableEstimate: true,
        isPermit2: true,
      },
      paramsSerializer: { indexes: null },
    };

    try {
      return await this.providerGet(url, config);
    } catch (error) {
      throw createProviderBadRequestException(error);
    }
  }

  async getFusionPlusSwapQuote(
    fusionPlusSwapQuote: FusionPlusSwapQuoteDto,
    requestedWallet?: Wallet,
  ) {
    const verifiedFusionPlusSwapQuote = requestedWallet
      ? withExplicitVerifiedWalletAddress(
          fusionPlusSwapQuote,
          requestedWallet,
          'walletAddress',
          resolveWalletChain(fusionPlusSwapQuote.srcChain),
        )
      : fusionPlusSwapQuote;
    const {
      srcChain,
      dstChain,
      srcTokenAddress,
      dstTokenAddress,
      amount,
      walletAddress,
    } = verifiedFusionPlusSwapQuote;
    const url = this.buildOneInchUrl(
      'FUSION_PLUS_QUOTER_BASE',
      'quote/receive',
    );
    const config: AxiosRequestConfig = {
      headers: { Authorization: `Bearer ${process.env.INCH_API_KEY}` },
      params: {
        walletAddress,
        amount,
        srcChain: ChainId[srcChain],
        dstChain: ChainId[dstChain],
        srcTokenAddress,
        dstTokenAddress,
        enableEstimate: true,
        isPermit2: true,
      },
      paramsSerializer: { indexes: null },
    };

    try {
      return await this.providerGet(url, config);
    } catch (error) {
      throw createProviderBadRequestException(error);
    }
  }

  async buildFusionOrder(fusionOrder: FusionOrderDto, verifiedWallet?: Wallet) {
    const verifiedFusionOrder = verifiedWallet
      ? withExplicitVerifiedWalletAddress(
          fusionOrder,
          verifiedWallet,
          'walletAddress',
          resolveWalletChain(fusionOrder.chain),
        )
      : fusionOrder;
    const { quote, tokenIn, tokenOut, amount, walletAddress, chain } =
      verifiedFusionOrder;
    const usePermit2 = verifiedFusionOrder.usePermit2 === true;
    if (usePermit2 && verifiedFusionOrder.eip2612) {
      throw new BadRequestException('Use either Permit2 or an EIP-2612 permit');
    }
    const permit = usePermit2
      ? this.fusionPermit2Permit(verifiedFusionOrder)
      : verifiedFusionOrder.eip2612
        ? await this.fusionEip2612Permit(verifiedFusionOrder)
        : undefined;
    const config: AxiosRequestConfig = {
      headers: { Authorization: `Bearer ${process.env.INCH_API_KEY}` },
      params: {
        fee: 0,
        isPermit2: usePermit2,
        ...(permit ? { permit } : {}),
        additionalAuctionStartDelay: 30,
        walletAddress,
        amount,
        toTokenAddress: tokenOut,
        fromTokenAddress: tokenIn,
      },
      paramsSerializer: { indexes: null },
    };
    try {
      return await this.providerPost(
        this.buildOneInchUrl('QUOTER_BASE', `${ChainId[chain]}/quote/build`),
        quote,
        config,
      );
    } catch (error) {
      throw createProviderBadRequestException(error);
    }
  }

  private async fusionEip2612Permit(order: FusionOrderDto): Promise<string> {
    const p = order.eip2612!;
    if (order.tokenIn.toLowerCase() === NATIVE_TOKEN_ADDRESS.toLowerCase()) {
      throw new BadRequestException('A permit does not apply to native tokens');
    }
    if (!order.walletAddress) {
      throw new BadRequestException('walletAddress is required for a permit');
    }
    const values: Eip2612Values = {
      owner: order.walletAddress,
      value: BigInt(p.value),
      nonce: BigInt(p.nonce),
      deadline: BigInt(p.deadline),
    };
    if (values.value !== BigInt(order.amount)) {
      throw new BadRequestException('Permit amount does not match the order');
    }
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (values.deadline <= now + 60n) {
      throw new BadRequestException('Permit signature has expired');
    }
    if (values.deadline > now + EIP2612_MAX_VALIDITY_SEC) {
      throw new BadRequestException('Permit lasts too long');
    }
    const chainId = Number(ChainId[order.chain]);
    let domain: Awaited<ReturnType<typeof readEip2612Domain>>;
    let nonce: bigint | null;
    try {
      const provider = this.providerService.getProviderForChainId(chainId);
      [domain, nonce] = await Promise.all([
        readEip2612Domain(provider, order.tokenIn, chainId),
        readEip2612Nonce(provider, order.tokenIn, order.walletAddress),
      ]);
    } catch (error) {
      throw createProviderBadRequestException(error);
    }
    if (!domain || nonce == null) {
      throw new BadRequestException('This token does not support permits');
    }
    if (nonce !== values.nonce) {
      throw new BadRequestException('Permit nonce is stale, please try again');
    }
    verifyEip2612Signature(domain, values, p.signature);
    return encodeEip2612Permit(values, p.signature);
  }

  async prepareFusionPermit2(
    dto: FusionPermit2PrepareDto,
    verifiedWallet?: Wallet,
  ) {
    const verified = verifiedWallet
      ? withExplicitVerifiedWalletAddress(
          dto,
          verifiedWallet,
          'walletAddress',
          resolveWalletChain(dto.chain),
        )
      : dto;
    const { chain, tokenIn, amount, walletAddress } = verified;
    if (!walletAddress) {
      throw new BadRequestException('walletAddress is required');
    }
    if (tokenIn.toLowerCase() === NATIVE_TOKEN_ADDRESS.toLowerCase()) {
      return { mode: 'native' as const };
    }
    const needed = BigInt(amount);
    if (needed <= 0n) {
      throw new BadRequestException('amount must be positive');
    }
    const chainId = Number(ChainId[chain]);
    const token = ethers.getAddress(tokenIn);
    const owner = ethers.getAddress(walletAddress);

    try {
      const provider = this.providerService.getProviderForChainId(chainId);
      const erc20 = new ethers.Contract(token, ETH_ERC20_ABI, provider);
      const [routerAllowance, permit2Code, permit2TokenAllowance] =
        await Promise.all([
          withProviderControls('1inch:permit2:router-allowance', () =>
            erc20.allowance(owner, PERMIT2_SPENDER),
          ),
          withProviderControls('1inch:permit2:code', () =>
            provider.getCode(PERMIT2_ADDRESS),
          ),
          withProviderControls('1inch:permit2:token-allowance', () =>
            erc20.allowance(owner, PERMIT2_ADDRESS),
          ),
        ]);
      if (BigInt(routerAllowance) >= needed) {
        return { mode: 'router' as const };
      }

      const [domain, permitNonce] = await Promise.all([
        readEip2612Domain(provider, token, chainId),
        readEip2612Nonce(provider, token, owner),
      ]);
      if (domain && permitNonce != null) {
        const deadline =
          BigInt(Math.floor(Date.now() / 1000)) + EIP2612_VALIDITY_SEC;
        return {
          mode: 'eip2612' as const,
          typedData: buildEip2612TypedData(domain, {
            owner,
            value: needed,
            nonce: permitNonce,
            deadline,
          }),
        };
      }
      if (permit2Code === '0x') {
        return { mode: 'router' as const };
      }
      if (BigInt(permit2TokenAllowance) < needed) {
        const data = new ethers.Interface(
          ERC20_APPROVE_ABI,
        ).encodeFunctionData('approve', [PERMIT2_ADDRESS, needed]);
        return {
          mode: 'approve' as const,
          approveTx: { to: token, data, value: '0' },
        };
      }

      const permit2 = new ethers.Contract(PERMIT2_ADDRESS, PERMIT2_ABI, provider);
      const [allowed, expiration, nonce] = await withProviderControls(
        '1inch:permit2:allowance',
        () => permit2.allowance(owner, token, PERMIT2_SPENDER),
      );
      const now = BigInt(Math.floor(Date.now() / 1000));
      if (
        BigInt(allowed) >= needed &&
        BigInt(expiration) > now + PERMIT2_MIN_REMAINING_SEC
      ) {
        return { mode: 'permit2' as const, signatureRequired: false };
      }
      const deadline = now + PERMIT2_VALIDITY_SEC;
      return {
        mode: 'permit2' as const,
        signatureRequired: true,
        typedData: buildPermitSingleTypedData(chainId, {
          token,
          amount: needed,
          expiration: deadline,
          nonce: BigInt(nonce),
          sigDeadline: deadline,
        }),
      };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw createProviderBadRequestException(error);
    }
  }

  private fusionPermit2Permit(order: FusionOrderDto): string | undefined {
    if (order.tokenIn.toLowerCase() === NATIVE_TOKEN_ADDRESS.toLowerCase()) {
      throw new BadRequestException('Permit2 does not apply to native tokens');
    }
    if (!order.permit2) return undefined;
    if (!order.walletAddress) {
      throw new BadRequestException('walletAddress is required for Permit2');
    }
    const values: PermitSingleValues = {
      token: order.tokenIn,
      amount: BigInt(order.permit2.amount),
      expiration: BigInt(order.permit2.expiration),
      nonce: BigInt(order.permit2.nonce),
      sigDeadline: BigInt(order.permit2.sigDeadline),
    };
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (values.amount < BigInt(order.amount)) {
      throw new BadRequestException('Permit2 amount is below the order amount');
    }
    if (
      values.sigDeadline <= now + 60n ||
      values.expiration <= now + 60n
    ) {
      throw new BadRequestException('Permit2 signature has expired');
    }
    verifyPermit2Signature(
      Number(ChainId[order.chain]),
      order.walletAddress,
      values,
      order.permit2.signature,
    );
    return encodePermit2Permit(
      order.walletAddress,
      values,
      order.permit2.signature,
    );
  }

  async buildFusionPlusOrder(
    fusionPlusOrder: FusionPlusOrderDto,
    verifiedWallet?: Wallet,
  ) {
    const verifiedFusionPlusOrder = verifiedWallet
      ? withExplicitVerifiedWalletAddress(fusionPlusOrder, verifiedWallet)
      : fusionPlusOrder;
    try {
      const {
        quoteId,
        walletAddress,
        secretCount,
        requiresApprovalTransaction,
      } = verifiedFusionPlusOrder;
      const { secrets, secretHashes, hashLock } =
        this.generateSecrets(secretCount);

      await this.setSecretState(`quote:${quoteId}`, {
        secrets,
        secretHashes,
        hashLock,
        submittedIdx: new Set(),
      });

      const config: AxiosRequestConfig = {
        headers: { Authorization: `Bearer ${process.env.INCH_API_KEY}` },
        params: { quoteId },
        paramsSerializer: { indexes: null },
      };

      const body = {
        fee: 0,
        secretsHashList: secretHashes,
        preset: 'fast',
        walletAddress,
        hashLock,
        source: 'APP',
        ...(requiresApprovalTransaction && {
          additionalAuctionStartDelay: 20,
        }),
      };

      return await this.providerPost(
        this.buildOneInchUrl('FUSION_PLUS_QUOTER_BASE', 'quote/build/evm'),
        body,
        config,
      );
    } catch (error) {
      this.logger.error("error in buildFusionPlusOrder:",error)
      await this.delSecretState(`quote:${verifiedFusionPlusOrder.quoteId}`);
      throw createProviderBadRequestException(error);
    }
  }

  async submitFusionOrder(
    _device: any,
    submitOrderDto: SubmitOrderDto,
    verifiedWallet?: Wallet,
  ) {
    if (verifiedWallet) {
      assertWalletAddressMatches(
        submitOrderDto.order?.maker,
        getVerifiedWalletAddressFromWallet(
          verifiedWallet,
          resolveWalletChain(submitOrderDto.chain),
        ),
        'order.maker',
      );
    }

    try {
      const { order, signature, extension, quoteId, chain } = submitOrderDto;
      const config: AxiosRequestConfig = {
        headers: { Authorization: `Bearer ${process.env.INCH_API_KEY}` },
        params: {},
        paramsSerializer: { indexes: null },
      };
      const body = { order, signature, quoteId, extension };
      return await this.providerPost(
        this.buildOneInchUrl(
          'INCH_RELAYER_BASE',
          `${ChainId[chain]}/order/submit`,
        ),
        body,
        config,
      );
    } catch (error: any) {
      this.logger.error(error)
      throw createProviderBadRequestException(error);
    }
  }

  async submitFusionPlusOrder(
    _device: any,
    submitOrderDto: SubmitOrderDto,
    verifiedWallet?: Wallet,
  ) {
    if (verifiedWallet) {
      assertWalletAddressMatches(
        submitOrderDto.order?.maker,
        getVerifiedWalletAddressFromWallet(
          verifiedWallet,
          resolveWalletChain(submitOrderDto.chain),
        ),
        'order.maker',
      );
    }

    const { order, signature, extension, quoteId, chain, orderHash } =
      submitOrderDto;
    const tempKey = `quote:${quoteId}`;

    const secretState = await this.getSecretState(tempKey);
    if (!secretState) {
      throw new BadRequestException(
        `Secrets not found for quoteId "${quoteId}". Call buildFusionPlusOrder first.`,
      );
    }

    try {
      const config: AxiosRequestConfig = {
        headers: { Authorization: `Bearer ${process.env.INCH_API_KEY}` },
        params: {},
        paramsSerializer: { indexes: null },
      };
      const body = {
        order,
        srcChainId: ChainId[chain],
        signature,
        quoteId,
        extension,
      };

      const data = await this.providerPost(
        this.buildOneInchUrl('FUSION_PLUS_RELAYER_BASE', 'submit'),
        body,
        config,
      );

      await this.delSecretState(tempKey);
      await this.setSecretState(orderHash, secretState);

      const rawSecretsStr = await this.redisService.getKey(
        `fusion_secrets:${quoteId}`,
      );
      if (rawSecretsStr) {
        try {
          const rawSecrets = JSON.parse(rawSecretsStr);
          encryptFusionSecrets(rawSecrets);
          await this.redisService.delKey(`fusion_secrets:${quoteId}`);
        } catch {
          await this.redisService.delKey(`fusion_secrets:${quoteId}`);
        }
      }

      this.startSecretRevealPoller(orderHash);

      return data;
    } catch (error: any) {
      this.logger.error("error",error)
      await this.delSecretState(tempKey);
      await this.delSecretState(orderHash);
      throw createProviderBadRequestException(error);
    }
  }

  private stopSecretRevealPoller(orderHash: string): void {
    const timeout = this.activeSecretPollers.get(orderHash);
    if (timeout) {
      clearTimeout(timeout);
    }
    this.activeSecretPollers.delete(orderHash);
    this.secretPollReschedules.delete(orderHash);
    this.sourceRefreshTriggered.delete(orderHash);
  }

  private getErrorMessage(err: unknown): unknown {
    return err instanceof Error ? err.message : err;
  }

  private async refreshSourcePortfolio(orderHash: string): Promise<void> {
    const result = await this.swapOrderService.findByTxHash(orderHash);
    if (!result.ok || !result.data) {
      this.logger.warn(
        `[${orderHash}] Could not load order for source portfolio refresh`,
      );
      return;
    }

    const { deviceId, walletAddress, fromChain } = result.data;
    if (!deviceId) {
      return;
    }

    try {
      await this.portfolioService.refreshPortfolio(
        String(deviceId),
        walletAddress,
        [fromChain],
      );
    } catch (err) {
      this.logger.error(
        `[${orderHash}] Failed to refresh source portfolio after secret reveal`,
        this.getErrorMessage(err),
      );
    }
  }

  private mapFusionPlusStatus(status: SDKOrderStatus): SwapOrderStatus {
    return SwapOrderStatus[
      status.toUpperCase() as keyof typeof SwapOrderStatus
    ];
  }

  private getPendingRecoveryWindowMs(): number {
    const configuredWindowMs = Number(process.env.PENDING_RECOVERY_WINDOW_MS);
    return Number.isFinite(configuredWindowMs) && configuredWindowMs > 0
      ? configuredWindowMs
      : PENDING_RECOVERY_WINDOW_MS;
  }

  private getSecretStateTtlSeconds(): number {
    const configuredTtlSeconds = Number(
      process.env.FUSION_SECRET_STATE_TTL_SECONDS,
    );
    return Number.isFinite(configuredTtlSeconds) && configuredTtlSeconds > 0
      ? configuredTtlSeconds
      : DEFAULT_FUSION_SECRET_STATE_TTL_SECONDS;
  }

  private async sendOrderStatusNotification(
    orderStatusUpdate: any,
    orderStatus: SwapOrderStatus,
  ): Promise<void> {
    if (
      orderStatus === SwapOrderStatus.REFUNDING ||
      !orderStatusUpdate?.deviceFcmToken
    ) {
      return;
    }

    try {
      await this.firebaseNotificationService.sendNotification(
        orderStatusUpdate.deviceFcmToken as string,
        {
          title: `Order ${orderStatus}: ${orderStatusUpdate?.amountOut} ${orderStatusUpdate?.toToken}`,
          body: `From ${orderStatusUpdate?.walletAddress?.slice(0, 4)}.....${orderStatusUpdate?.walletAddress?.slice(-4)}`,
          data: {
            network: orderStatusUpdate?.fromChain || '',
            txHash: orderStatusUpdate?.txHash || '',
          },
        },
      );
    } catch {
      return;
    }
  }

  private async updateOrderStatusAndNotify(
    orderHash: string,
    orderStatus: SwapOrderStatus,
  ): Promise<any> {
    const orderStatusUpdate = await this.swapOrderService.updateOrderByHash({
      txHash: orderHash,
      orderStatus,
    });
    await this.sendOrderStatusNotification(orderStatusUpdate, orderStatus);
    return orderStatusUpdate;
  }

  private async exhaustSecretRevealPoller(orderHash: string): Promise<boolean> {
    try {
      const existing = await this.swapOrderService.findByTxHash(orderHash);
      const alreadyExhausted =
        existing.ok && existing.data?.status === SwapOrderStatus.EXHAUSTED;

      const orderStatusUpdate = alreadyExhausted
        ? existing.data
        : await this.updateOrderStatusAndNotify(
            orderHash,
            SwapOrderStatus.EXHAUSTED,
          );
      if (alreadyExhausted) {
        this.logger.log(
          `[${orderHash}] fusion+ poller re-exhausted, notification skipped`,
        );
      }
      this.stopSecretRevealPoller(orderHash);
      await this.saveExhaustedForReconciliation(orderHash, orderStatusUpdate);
      this.stopSecretRevealPoller(orderHash);
      return true;
    } catch {
      return false;
    }
  }

  private async saveExhaustedForReconciliation(
    orderHash: string,
    order?: any,
  ): Promise<void> {
    try {
      await this.exhaustedOrderService.upsertByTxHash(orderHash, {
        provider: swapProvider.ONEINCH_FUSION_PLUS,
        swapOrderId: order?._id ?? null,
        deviceFcmToken: order?.deviceFcmToken ?? null,
      });
      this.logger.log(
        `[${orderHash}] Saved to ExhaustedOrders for reconciliation`,
      );
    } catch (err) {
      this.logger.error(
        `[${orderHash}] Failed to save exhausted order for reconciliation`,
        this.getErrorMessage(err),
      );
    }
  }

  async resumeSecretRevealPolling(orderHash: string): Promise<boolean> {
    if (this.activeSecretPollers.has(orderHash)) {
      this.logger.log(
        `[${orderHash}] fusion+ poller already active, skipping reconciliation resume`,
      );
      return true;
    }

    const secretState = await this.getSecretState(orderHash);
    if (!secretState) {
      this.logger.warn(
        `[${orderHash}] fusion+ reconciliation found no secret state in redis, cannot resume`,
      );
      return false;
    }

    this.logger.log(
      `[${orderHash}] fusion+ reconciliation resuming secret reveal polling`,
    );
    this.secretPollReschedules.delete(orderHash);
    this.startSecretRevealPoller(orderHash);
    return true;
  }

  async reconcileExhaustedOrderStatus(orderHash: string): Promise<boolean> {
    const result = await this.swapOrderService.findByTxHash(orderHash);
    if (!result.ok || !result.data) {
      this.logger.warn(
        `[${orderHash}] fusion+ reconciliation could not load order`,
      );
      return false;
    }

    if (result.data.status !== SwapOrderStatus.EXHAUSTED) {
      this.logger.debug(
        `[${orderHash}] fusion+ reconciliation skipped, order status is ${result.data.status}`,
      );
      return false;
    }

    const { status } = await withProviderControls(
      '1inch:fusion-plus:order-status',
      () => this.sdk.getOrderStatus(orderHash),
      { maxAttempts: 1, shouldRecordFailure: () => false },
    );

    if (!FINAL_ORDER_STATUSES.has(status)) {
      this.logger.log(
        `[${orderHash}] fusion+ reconciliation status ${status} is not final`,
      );
      return false;
    }

    await this.updateOrderStatusAndNotify(
      orderHash,
      this.mapFusionPlusStatus(status),
    );
    this.logger.log(
      `[${orderHash}] fusion+ reconciliation finalized order as ${status}`,
    );
    return true;
  }

  private startSecretRevealPoller(orderHash: string): void {
    if (this.activeSecretPollers.has(orderHash)) {
      return;
    }

    let retryDelayMs = SECRET_POLL_INTERVAL_MS;

    const schedule = (delayMs: number): void => {
      const timeout = setTimeout(() => void tick(), delayMs);
      this.activeSecretPollers.set(orderHash, timeout);
    };

    const rescheduleOrExhaust = async (delayMs: number): Promise<void> => {
      const rescheduleCount = this.secretPollReschedules.get(orderHash) ?? 0;

      if (rescheduleCount >= SECRET_POLL_MAX_RESCHEDULES) {
        await this.exhaustSecretRevealPoller(orderHash);
        return;
      }

      const nextRescheduleCount = rescheduleCount + 1;
      this.secretPollReschedules.set(orderHash, nextRescheduleCount);
      schedule(delayMs);
    };

    const tick = async (): Promise<void> => {
      const secretState = await this.getSecretState(orderHash);
      if (!secretState) {
        this.stopSecretRevealPoller(orderHash);
        return;
      }

      try {
        const { status } = await withProviderControls(
          '1inch:fusion-plus:order-status',
          () => this.sdk.getOrderStatus(orderHash),
          { maxAttempts: 1, shouldRecordFailure: () => false },
        );

        if (SECRET_SUBMIT_ORDER_STATUSES.has(status)) {
          const data = await withProviderControls(
            '1inch:fusion-plus:ready-fills',
            () => this.sdk.getReadyToAcceptSecretFills(orderHash),
            { maxAttempts: 1, shouldRecordFailure: () => false },
          );
          let stateUpdated = false;
          this.logger.debug(`fills length: ${data?.fills?.length || 0}`);
          for (const { idx } of data.fills) {
            if (secretState.submittedIdx.has(idx)) {
              continue;
            }

            const secret = secretState.secrets[idx];
            if (!secret) {
              continue;
            }

            await withProviderControls(
              '1inch:fusion-plus:submit-secret',
              () => this.sdk.submitSecret(orderHash, secret),
              { maxAttempts: 1, shouldRecordFailure: () => false },
            );
            secretState.submittedIdx.add(idx);
            stateUpdated = true;
          }

          if (stateUpdated) {
            await this.setSecretState(orderHash, secretState);
            if (!this.sourceRefreshTriggered.has(orderHash)) {
              this.sourceRefreshTriggered.add(orderHash);
              void this.refreshSourcePortfolio(orderHash);
            }
          }

          retryDelayMs = SECRET_POLL_INTERVAL_MS;
          await rescheduleOrExhaust(retryDelayMs);
          return;
        }

        if (status === SDKOrderStatus.Refunding) {
          await this.updateOrderStatusAndNotify(
            orderHash,
            SwapOrderStatus.REFUNDING,
          );

          retryDelayMs = SECRET_POLL_INTERVAL_MS;
          await rescheduleOrExhaust(retryDelayMs);
          return;
        }

        if (FINAL_ORDER_STATUSES.has(status)) {
          const resolvedStatus = this.mapFusionPlusStatus(status);
          await this.updateOrderStatusAndNotify(orderHash, resolvedStatus);
          await this.delSecretState(orderHash);
          this.stopSecretRevealPoller(orderHash);
          return;
        }

        retryDelayMs = SECRET_POLL_INTERVAL_MS;
        await rescheduleOrExhaust(retryDelayMs);
      } catch {
        retryDelayMs = Math.min(
          retryDelayMs + SECRET_POLL_RETRY_STEP_MS,
          SECRET_POLL_MAX_RETRY_DELAY_MS,
        );
        await rescheduleOrExhaust(retryDelayMs);
      }
    };

    schedule(retryDelayMs);
  }

  async recoverPendingFusionPlusOrders(): Promise<void> {
    if (this.isRecoveringPendingOrders) {
      return;
    }

    this.isRecoveringPendingOrders = true;
    try {
      const since = new Date(Date.now() - this.getPendingRecoveryWindowMs());
      const result = await this.swapOrderService.findByProviderAndStatusesSince(
        swapProvider.ONEINCH_FUSION_PLUS,
        [SwapOrderStatus.PENDING, SwapOrderStatus.REFUNDING],
        since,
      );
      if (!result.ok) {
        return;
      }

      const { data: pending } = result;
      if (!pending.length) {
        return;
      }

      for (const order of pending) {
        if (this.activeSecretPollers.has(order.txHash)) {
          continue;
        }

        const secretState = await this.getSecretState(order.txHash);
        if (!secretState) {
          continue;
        }
        this.logger.log(`[${order.txHash}] resuming secret reveal polling`);

        this.startSecretRevealPoller(order.txHash);
      }
    } finally {
      this.isRecoveringPendingOrders = false;
    }
  }

  async cancelOrder(cancelFusionOrderDto: CancelFusionOrderDto) {
    const { chain, orderHash } = cancelFusionOrderDto;
    const url = this.buildOneInchUrl(
      'QUOTER_BASE',
      `${ChainId[chain]}/order/cancel`,
    );

    const config: AxiosRequestConfig = {
      headers: { Authorization: `Bearer ${process.env.INCH_API_KEY}` },
      params: {},
      paramsSerializer: { indexes: null },
    };
    try {
      return await this.providerPost(url, { orderHash }, config);
    } catch (error) {
      throw createProviderBadRequestException(error);
    }
  }

  private generateSecrets(count: number): {
    secrets: string[];
    secretHashes: string[];
    hashLock: HashLock;
  } {
    const secrets = Array.from({ length: count }, () =>
      ethers.hexlify(ethers.randomBytes(32)),
    );

    const secretHashes = secrets.map((s) => HashLock.hashSecret(s));

    let hashLock: HashLock;
    if (count > 2) {
      const merkleLeaves = HashLock.getMerkleLeavesFromSecretHashes(
        secretHashes as MerkleLeaf[],
      );
      hashLock = HashLock.forMultipleFills(merkleLeaves);
    } else {
      hashLock = HashLock.forSingleFill(secrets[0]);
    }

    return { secrets, secretHashes, hashLock };
  }

  createSecretForQuoteId(quoteId: string, index: number) {
    const secret = crypto
      .createHmac('sha256', process.env.MASTER_HASH_KEY as string)
      .update(`${index}-${quoteId}`)
      .digest();
    return ethers.hexlify(secret);
  }

  async orderStatus(
    inchOrderStatusDto: InchOrderStatusDto,
    walletAddress: Wallet,
  ) {
    await this.assertOrderBelongsToVerifiedWallet(
      getVerifiedWalletAddressFromWallet(
        walletAddress,
        resolveWalletChain(inchOrderStatusDto.chain),
      ),
      inchOrderStatusDto.orderHash,
      walletAddress,
    );

    if (
      inchOrderStatusDto.swapProvider === swapProvider['ONEINCH_FUSION_PLUS']
    ) {
      return await this.fusionPlusOrderStatus(inchOrderStatusDto);
    }
    const url = this.buildOneInchUrl(
      'INCH_ORDER_BASE',
      `${ChainId[inchOrderStatusDto.chain]}/order/status/${inchOrderStatusDto.orderHash}`,
    );
    const config: AxiosRequestConfig = {
      headers: { Authorization: `Bearer ${process.env.INCH_API_KEY}` },
      params: {},
      paramsSerializer: { indexes: null },
    };

    try {
      const data = await this.providerGet<any>(url, config);
      if (data.status) {
        await this.swapOrderService.updateOrderByHash({
          txHash: inchOrderStatusDto.orderHash,
          orderStatus: SwapOrderStatus[data.status.toUpperCase()],
        });
        // await this.firebaseNotificationService.sendNotification(
        //   orderStatusUpdate?.deviceFcmToken as string,
        //   {
        //     title: `Received: ${orderStatusUpdate?.amountOut} ${orderStatusUpdate?.toToken}`,
        //     body: `From ${orderStatusUpdate?.walletAddress}`,
        //     data: { "network": orderStatusUpdate?.fromChain || "", "txHash": orderStatusUpdate?.txHash || "" },
        //   },
        // );
      }
      return data;
    } catch (error) {
      throw createProviderBadRequestException(error);
    }
  }

  async fusionPlusOrderStatus(inchOrderStatusDto: InchOrderStatusDto) {
    const url = this.buildOneInchUrl(
      'FUSION_PLUS_ORDER_BASE',
      inchOrderStatusDto.orderHash,
    );
    const config: AxiosRequestConfig = {
      headers: { Authorization: `Bearer ${process.env.INCH_API_KEY}` },
      params: {},
      paramsSerializer: { indexes: null },
    };

    try {
      const data = await this.providerGet<any>(url, config);
      if (data.status) {
        await this.swapOrderService.updateOrderByHash({
          txHash: inchOrderStatusDto.orderHash,
          orderStatus: SwapOrderStatus[data.status.toUpperCase()],
        });
        // await this.firebaseNotificationService.sendNotification(
        //   orderStatusUpdate?.deviceFcmToken as string,
        //   {
        //     title: `Received: ${orderStatusUpdate?.amountOut} ${orderStatusUpdate?.toToken}`,
        //     body: `From ${orderStatusUpdate?.walletAddress?.slice(0, 4)}.....${orderStatusUpdate?.walletAddress?.slice(-4)}`,
        //     data: { "network": orderStatusUpdate?.fromChain || "", "txHash": orderStatusUpdate?.txHash || "" },
        //   },
        // );
      }
      return data;
    } catch (error) {
      throw createProviderBadRequestException(error);
    }
  }

  private async assertOrderBelongsToVerifiedWallet(
    walletAddress: string,
    orderHash: string,
    verifiedWallet: Wallet,
  ): Promise<void> {
    const result = await this.swapOrderService.findOrderByHashForVerifiedWallet(
      orderHash,
      walletAddress,
      verifiedWallet,
    );

    if (!result.ok) {
      throw new InternalServerErrorException(
        'Could not verify order ownership.',
      );
    }

    if (!result.data) {
      throw new NotFoundException('Order not found.');
    }
  }

  async fireCustomNotification(device: any, notificationDto: NotificationDto) {
    if (!device?.fcmToken) {
      return false;
    }

    try {
      await this.firebaseNotificationService.sendNotification(
        device.fcmToken as string,
        {
          title: notificationDto.title,
          body: notificationDto.body,
          data: notificationDto.data,
        },
      );
      return true;
    } catch {
      throw new BadRequestException('unable to send notification');
    }
  }
}

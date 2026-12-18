import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { AlphaRouter, SwapType } from '@uniswap/smart-order-router';
import {
  CurrencyAmount,
  Ether,
  Percent,
  Token,
  TradeType,
} from '@uniswap/sdk-core';
import { JsonRpcProvider } from '@ethersproject/providers';
import { ethers, parseUnits, TransactionRequest, ZeroAddress } from 'ethers';
import axios, { AxiosRequestConfig } from 'axios';
import { ProviderService } from '../../provider/provider.service';
import {
  ResolvedSwapQuoteDto,
  ResolvedTokenInfoDto,
  SwapQuoteDto,
} from '../../common/dto/swapQuote.dto';
import { SwapQuote } from '../../common/interface/swap.interface';
import { ChainEnum, ChainId } from '../../common/enums/chain.enum';
import {
  createProviderBadRequestException,
  ProviderErrorCode,
  throwIfHttpException,
} from '../../common/utils/provider-error.util';
import {
  getProviderHttpTimeoutMs,
  withProviderControls,
} from '../../common/utils/retry.util';
import { validateProviderUrl } from '../../common/config/provider-url.config';
import { bumpEvmFee } from '../../common/utils/evm-fee.util';
import { TokenMetadataService } from '../../common/services/tokenMetadata.service';
import {
  resolveWalletChain,
  type Wallet,
  withExplicitVerifiedWalletAddress,
} from '../../common/helpers/requestWallet';

type UniswapSwapRoute = NonNullable<Awaited<ReturnType<AlphaRouter['route']>>>;

const DEFAULT_UNISWAP_API_BASE_URL = 'https://trade-api.gateway.uniswap.org/v1';
const UNISWAP_ALLOWED_HOSTS = ['trade-api.gateway.uniswap.org'];
const ROUTER_SLIPPAGE_BPS = 50;
const BPS_DENOMINATOR = 10_000;

@Injectable()
export class UniswapService {
  private readonly logger = new Logger(UniswapService.name);

  constructor(
    private readonly rpcService: ProviderService,
    private readonly tokenMetadataService: TokenMetadataService,
  ) {}

  private async withProviderControl<T>(
    action: string,
    operation: (attempt: number) => Promise<T>,
  ): Promise<T> {
    return withProviderControls(`uniswap:quoter:${action}`, operation);
  }

  private async resolveEip1559Fees(
    provider: JsonRpcProvider,
    feeData: {
      lastBaseFeePerGas?: { toString(): string } | null;
      maxFeePerGas?: { toString(): string } | null;
      maxPriorityFeePerGas?: { toString(): string } | null;
    },
  ): Promise<{
    maxFeePerGas: { toString(): string } | null | undefined;
    maxPriorityFeePerGas: { toString(): string } | null | undefined;
  }> {
    const fallback = {
      maxFeePerGas: feeData.maxFeePerGas,
      maxPriorityFeePerGas: feeData.maxPriorityFeePerGas,
    };
    if (feeData.lastBaseFeePerGas == null) return fallback;
    try {
      const tipHex = await this.withProviderControl('priority-fee', () =>
        provider.send('eth_maxPriorityFeePerGas', []),
      );
      const tip = BigInt(tipHex);
      const baseFee = BigInt(feeData.lastBaseFeePerGas.toString());
      return { maxFeePerGas: baseFee * 2n + tip, maxPriorityFeePerGas: tip };
    } catch {
      return fallback;
    }
  }

  private isZeroAddress(value: string): boolean {
    const list = [
      '0X0000000000000000000000000000000000000000',
      '0XEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE',
      'ETH',
      'BNB',
      'MATIC',
      'POL',
      'AVAX',
    ];
    return list.includes(value.toUpperCase());
  }

  private buildToken(token: ResolvedTokenInfoDto, chainId: number) {
    const native = this.isZeroAddress(token.address);
    if (native) {
      return Ether.onChain(chainId);
    }

    return new Token(
      chainId,
      token.address,
      Number(token.decimals),
      token.symbol,
    );
  }

  async getSwapQuote(
    swapQuote: ResolvedSwapQuoteDto,
  ): Promise<SwapQuote | Record<string, unknown>> {
    if (this.isCrossChainQuote(swapQuote)) {
      return await this.getCrossChainQuote(swapQuote);
    }

    return await this.getQuote(swapQuote);
  }

  private isCrossChainQuote(swapQuote: SwapQuoteDto): boolean {
    return (
      String(swapQuote.tokenIn?.chainId) !== String(swapQuote.tokenOut?.chainId)
    );
  }

  private async getCrossChainQuote(
    swapQuote: ResolvedSwapQuoteDto,
  ): Promise<Record<string, unknown>> {
    const apiKey = process.env.UNISWAP_API_KEY;

    if (!apiKey) {
      throw new BadRequestException(
        'UNISWAP_API_KEY is required for cross-chain Uniswap quotes',
      );
    }

    if (!swapQuote.recipient) {
      throw new BadRequestException(
        'recipient is required for cross-chain Uniswap quotes',
      );
    }

    const url = `${this.getUniswapApiBaseUrl()}/quote`;
    const payload = {
      amount: this.toBaseUnitAmount(swapQuote),
      slippageTolerance: swapQuote.slippage ?? 0.5,
      swapper: swapQuote.recipient,
      tokenIn: swapQuote.tokenIn.address,
      tokenInChainId: swapQuote.tokenIn.chainId,
      tokenOut: swapQuote.tokenOut.address,
      tokenOutChainId: swapQuote.tokenOut.chainId,
      type: 'EXACT_INPUT',
    };
    const config: AxiosRequestConfig = {
      timeout: getProviderHttpTimeoutMs(),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-api-key': apiKey,
      },
    };

    try {
      const response = await withProviderControls(
        'uniswap:trading-api:quote',
        () => axios.post<Record<string, unknown>>(url, payload, config),
      );

      return response.data;
    } catch (error) {
      throwIfHttpException(error);
      throw createProviderBadRequestException(error);
    }
  }

  private getUniswapApiBaseUrl(): string {
    return validateProviderUrl(
      process.env.UNISWAP_API_BASE_URL ?? DEFAULT_UNISWAP_API_BASE_URL,
      {
        source: 'UNISWAP_API_BASE_URL',
        allowedHosts: UNISWAP_ALLOWED_HOSTS,
      },
    );
  }

  private toBaseUnitAmount(swapQuote: ResolvedSwapQuoteDto): string {
    const decimals = Number(swapQuote.tokenIn.decimals);

    if (!Number.isInteger(decimals) || decimals < 0) {
      throw new BadRequestException('tokenIn decimals are required');
    }

    return parseUnits(swapQuote.amount, decimals).toString();
  }

  async buildSwapResponse(dto: SwapQuoteDto, verifiedWallet?: Wallet) {
    const walletChain = resolveWalletChain(
      dto.tokenIn?.chainId ?? dto.tokenOut?.chainId,
    );
    const normalizedDto = await this.tokenMetadataService.normalizeSwapQuote(
      verifiedWallet
        ? withExplicitVerifiedWalletAddress(
            dto,
            verifiedWallet,
            'recipient',
            walletChain,
          )
        : dto,
    );
    const quote = await this.buildSwapTx(normalizedDto);
    return {
      success: true,
      data: quote,
    };
  }

  async getQuote(
    swapQuote: ResolvedSwapQuoteDto,
    internalCall: true,
  ): Promise<UniswapSwapRoute>;
  async getQuote(
    swapQuote: ResolvedSwapQuoteDto,
    internalCall?: false,
  ): Promise<SwapQuote>;
  async getQuote(
    swapQuote: ResolvedSwapQuoteDto,
    internalCall: boolean = false,
  ): Promise<SwapQuote | UniswapSwapRoute> {
    try {
      const { tokenIn, tokenOut, amount, recipient } = swapQuote;
      const provider = new JsonRpcProvider(
        this.rpcService.getChainRpcUrl(ChainEnum[ChainId[tokenIn.chainId]]),
      );
      const router = new AlphaRouter({
        chainId: tokenIn.chainId,
        provider: provider as any,
      });
      const isNativeIn = tokenIn.address === ZeroAddress;
      const isNativeOut = tokenOut.address === ZeroAddress;
      const tokenInput = isNativeIn
        ? Ether.onChain(tokenIn.chainId)
        : this.buildToken(tokenIn, tokenIn.chainId);
      const tokenOutput = isNativeOut
        ? Ether.onChain(tokenOut.chainId)
        : this.buildToken(tokenOut, tokenOut.chainId);
      const rawAmount = parseUnits(amount, Number(tokenIn.decimals));
      const amountIn = CurrencyAmount.fromRawAmount(
        tokenInput,
        rawAmount.toString(),
      );
      const route = await this.withProviderControl('route', () =>
        router.route(amountIn, tokenOutput, TradeType.EXACT_INPUT, {
          recipient: recipient,
          slippageTolerance: new Percent(ROUTER_SLIPPAGE_BPS, BPS_DENOMINATOR), // 0.5%
          deadline: Math.floor(Date.now() / 1000) + 1800,
          type: SwapType.SWAP_ROUTER_02,
        }),
      );
      if (!route) {
        this.logger.error('No route found');
        throw createProviderBadRequestException(
          new Error('No route found'),
          ProviderErrorCode.RouteNotFound,
        );
      }
      const outputSwapAmt = route.quote.toExact();
      const minimumReceived = this.getMinimumReceived(
        outputSwapAmt,
        Number(tokenOut.decimals),
      );
      const gasCostWei =
        BigInt(route.estimatedGasUsed.toString()) *
        BigInt(route.gasPriceWei.toString());
      const networkFee = ethers.formatEther(gasCostWei);
      const tokenPath = route.route[0].tokenPath.map((t) => t.symbol);
      const isMultiHop = tokenPath.length > 2;
      const firstRoute = route.route[0] as {
        pools?: Array<{ fee?: { toString(): string } }>;
      };
      const fee = firstRoute.pools?.[0]?.fee?.toString() || 'N/A';
      return internalCall
        ? route
        : {
            inputAmount: amount,
            inputToken: tokenIn.symbol,
            outputAmount: outputSwapAmt,
            outputToken: tokenOut.symbol,
            pricePerToken: (Number(outputSwapAmt) / Number(amount)).toString(),
            fee: fee,
            isMultiHop: isMultiHop,
            minimumReceived: minimumReceived,
            networkFee: Number(networkFee),
          };
    } catch (e) {
      this.logger.error('error', e);
      throwIfHttpException(e);
      throw createProviderBadRequestException(e);
    }
  }
  private getMinimumReceived(outputAmount: string, decimals: number): string {
    const slippageFraction = ROUTER_SLIPPAGE_BPS / BPS_DENOMINATOR;
    return (Number(outputAmount) * (1 - slippageFraction)).toFixed(decimals);
  }

  async buildSwapTx(
    swapQuote: ResolvedSwapQuoteDto,
  ): Promise<TransactionRequest[]> {
    try {
      const { tokenIn, recipient } = swapQuote;
      const txs: TransactionRequest[] = [];
      const route = await this.getQuote(swapQuote, true);
      if (!route || !route.methodParameters) {
        throw new BadRequestException('Failed build tx');
      }
      const provider = new JsonRpcProvider(
        this.rpcService.getChainRpcUrl(ChainEnum[ChainId[tokenIn.chainId]]),
      );
      const nonce = await this.withProviderControl('transaction-count', () =>
        provider.getTransactionCount(recipient, 'pending'),
      );
      const feeData = await this.withProviderControl('fee-data', () =>
        provider.getFeeData(),
      );
      const fees = await this.resolveEip1559Fees(provider, feeData);
      const isNativeIn = this.isZeroAddress(tokenIn.address);
      const erc20Interface = new ethers.Interface([
        'function approve(address spender,uint256 amount)',
      ]);
      //  APPROVE TX
      if (!isNativeIn) {
        txs.push({
          to: tokenIn.address,
          from: recipient,
          data: erc20Interface.encodeFunctionData('approve', [
            route.methodParameters.to,
            this.toBaseUnitAmount(swapQuote),
          ]),
          nonce: nonce,
          chainId: tokenIn.chainId,
          type: 2,
          maxFeePerGas: bumpEvmFee(fees.maxFeePerGas)?.toString(),
          maxPriorityFeePerGas: bumpEvmFee(
            fees.maxPriorityFeePerGas,
          )?.toString(),
          gasLimit: '76056',
        });
      }
      //SWAP TX
      txs.push({
        to: route.methodParameters.to,
        from: recipient,
        data: route.methodParameters.calldata,
        value: route.methodParameters.value,
        nonce: isNativeIn ? nonce : nonce + 1,
        chainId: tokenIn.chainId,
        type: 2,
        maxFeePerGas: bumpEvmFee(fees.maxFeePerGas)?.toString(),
        maxPriorityFeePerGas: bumpEvmFee(fees.maxPriorityFeePerGas)?.toString(),
        gasLimit: '220000',
      });
      return txs;
    } catch (error) {
      throwIfHttpException(error);
      throw createProviderBadRequestException(error);
    }
  }
}

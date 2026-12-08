import {
  Injectable,
  Logger,
  ConflictException,
  InternalServerErrorException,
  ForbiddenException,
  Inject,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { getAddress } from 'ethers';
import { BridgeRepository } from '../bridge/repositories/bridge.repository';
import { BridgeTransfer } from '../bridge/types/bridge-transfer.type';
import { SwapOrders } from './schema/swapOrder.schema';
import { SwapOrderStatus } from '../common/enums/order.enum';
import {
  MultiChainWalletAddressDto,
  OrderByWalletQueryDto,
  StoreSwapOrderDto,
  UpdateTxStatusDto,
} from './dto/updateOrder.dto';
import { DbResult, SwapOrderRepository } from './swapOrder.repository';
import { PaginatedResult } from './dto/pagination.dto';
import {
  getVerifiedWalletAddressFromWallet,
  getWalletAddressValues,
  resolveWalletChain,
  type Wallet,
  walletContainsAddress,
  withExplicitVerifiedWalletAddress,
} from '../common/helpers/requestWallet';
import { swapProvider } from '../common/enums/chain.enum';
import { NearIntentPollerService } from '../swap/nearIntent/nearIntentPoller.service';
import { PortfolioService } from '../portfolio/portfolio.service';
import { RedisService } from '../redis/redis.service';
import { isStellarAddress } from '../common/utils/address.util';

const SUCCESS_STATUSES = [SwapOrderStatus.COMPLETED, SwapOrderStatus.EXECUTED];

@Injectable()
export class SwapOrderService {
  private readonly logger = new Logger(SwapOrderService.name);
  constructor(
    private readonly swapOrderRepository: SwapOrderRepository,
    private readonly redisService: RedisService,
    @Inject(forwardRef(() => NearIntentPollerService))
    private readonly nearIntentPollerService: NearIntentPollerService,
    private readonly portfolioService: PortfolioService,
    @Optional() private readonly bridgeRepository?: BridgeRepository,
  ) {}

  async store(
    device: any,
    dto: StoreSwapOrderDto,
    verifiedWallet?: Wallet,
  ): Promise<SwapOrders> {
    const { txHash, quoteId, provider, memo } = dto;
    try {
      const verifiedDto = verifiedWallet
        ? withExplicitVerifiedWalletAddress(
            dto,
            verifiedWallet,
            'walletAddress',
            resolveWalletChain(dto.fromChain),
          )
        : dto;
      let usdValue = verifiedDto.usdValue;

      if (['USDT', 'USDC'].includes(verifiedDto.fromToken?.toUpperCase())) {
        usdValue = Number(verifiedDto.amountIn);
      }

      const order = {
        ...verifiedDto,
        usdValue,
        ...(device?._id ? { deviceId: device._id } : {}),
        ...(device?.fcmToken ? { deviceFcmToken: device.fcmToken } : {}),
        ...(verifiedDto.provider === "STELLAR"? { status: SwapOrderStatus.COMPLETED }: {status:verifiedDto.status}),
      };

      if (provider === swapProvider.ONEINCH_FUSION_PLUS) {
        await this.redisService.setKey(
          `active_subscription:fusion_plus:${txHash}`,
          JSON.stringify({ orderHash: txHash, quoteId }),
        );
      }
      const createdOrder = await this.swapOrderRepository.create(order);
      if (provider === swapProvider.NEARINTENT) {
        const orderId = createdOrder._id.toHexString();
        void this.nearIntentPollerService
          .startPolling(txHash, orderId, memo)
          .catch((err) =>
            this.logger.error('Failed to start NEARINTENT poller', {
              txHash,
              orderId,
              err,
            }),
          );
      }
      return createdOrder;
    } catch (err: any) {
      if (err instanceof ConflictException) {
        throw err;
      }
      if (err.code === 11000) {
        throw new ConflictException(
          `Transaction with txHash "${dto.txHash}" already exists.`,
        );
      }
      this.logger.error('Failed to store transaction', err);
      throw new InternalServerErrorException('Could not save transaction.');
    }
  }

  async updateOrderStatus(
    orderHash: string,
    status: SwapOrderStatus,
  ): Promise<DbResult<void>> {
    const swapOrder = await this.swapOrderRepository.findByTxHash(orderHash);
    if (!swapOrder.ok || !swapOrder.data) {
      this.logger.error(`Swap order not found for orderHash ${orderHash}`);
      return { ok: false, error: 'updateStatus no data found' };
    }
    const result = await this.swapOrderRepository.updateStatus(
      orderHash,
      status,
    );
    if (result.ok) {
      this.triggerPortfolioRefresh(swapOrder.data, status);
    }
    return result;
  }

  async findByTxHash(txHash: string): Promise<DbResult<SwapOrders | null>> {
    return await this.swapOrderRepository.findByTxHash(txHash);
  }

  async findById(id: string): Promise<DbResult<SwapOrders | null>> {
    return await this.swapOrderRepository.findById(id);
  }

  async findOrderByHashForVerifiedWallet(
    txHash: string,
    walletAddressOrQuery: string | MultiChainWalletAddressDto,
    verifiedWallet: Wallet,
  ): Promise<DbResult<SwapOrders | null>> {
    const walletAddress =
      typeof walletAddressOrQuery === 'string'
        ? this.resolveVerifiedQueryAddress(walletAddressOrQuery, verifiedWallet)
        : this.resolveVerifiedQueryAddress(
            walletAddressOrQuery.address,
            verifiedWallet,
          );
    return await this.swapOrderRepository.findByTxHashForWallet(
      txHash,
      walletAddress,
    );
  }

  async findPendingByProvider(
    provider: swapProvider,
  ): Promise<DbResult<SwapOrders[]>> {
    return await this.swapOrderRepository.findPendingByProvider(provider);
  }

  async findPendingByProviderSince(
    provider: swapProvider,
    since: Date,
  ): Promise<DbResult<SwapOrders[]>> {
    return await this.swapOrderRepository.findPendingByProviderSince(
      provider,
      since,
    );
  }

  async findByProviderAndStatusesSince(
    provider: swapProvider,
    statuses: SwapOrderStatus[],
    since: Date,
  ): Promise<DbResult<SwapOrders[]>> {
    return await this.swapOrderRepository.findByProviderAndStatusesSince(
      provider,
      statuses,
      since,
    );
  }

  async findOrdersForVerifiedWallet(
    query: OrderByWalletQueryDto,
    verifiedWallet: Wallet,
  ): Promise<
    DbResult<
      PaginatedResult<SwapOrders> & {
        bridgeTransfers?: PaginatedResult<BridgeTransfer>;
      }
    >
  > {
    const verifiedQuery = {
      ...query,
      address: this.resolveVerifiedQueryAddress(query.address, verifiedWallet),
    };
    const result = await this.swapOrderRepository.findByWalletWithPagination(
      verifiedQuery.address,
      verifiedQuery,
    );
    if (!result.ok || !this.bridgeRepository) return result;
    return {
      ok: true,
      data: {
        ...result.data,
        bridgeTransfers: await this.bridgeTransfersForWallet(
          query.address ? [query.address] : getWalletAddressValues(verifiedWallet),
          result.data.page,
          result.data.limit,
        ),
      },
    };
  }

  private async bridgeTransfersForWallet(
    walletAddresses: string[],
    page: number,
    limit: number,
  ): Promise<PaginatedResult<BridgeTransfer>> {
    const evm = new Set<string>();
    const stellar = new Set<string>();
    for (const address of walletAddresses) {
      const value = address?.trim();
      if (!value) continue;
      if (/^0x[a-fA-F0-9]{40}$/.test(value)) evm.add(getAddress(value.toLowerCase()));
      else if (/^G[A-Z2-7]{55}$/.test(value)) stellar.add(value);
      else {
        const account = value.split('-').pop();
        if (account && /^G[A-Z2-7]{55}$/.test(account)) stellar.add(account);
      }
    }
    let data: BridgeTransfer[] = [];
    let total = 0;
    try {
      ({ data, total } = await this.bridgeRepository!.findByWalletAddresses(
        { evm: [...evm], stellar: [...stellar] },
        page,
        limit,
      ));
    } catch (err: any) {
      this.logger.error(`bridge transfers by wallet failed: ${err?.message ?? err}`);
    }
    const totalPages = Math.ceil(total / limit);
    return {
      data,
      total,
      page,
      limit,
      totalPages,
      hasNext: page < totalPages,
      hasPrev: page > 1,
    };
  }

  private resolveVerifiedQueryAddress(
    queryAddress: string | undefined | null,
    verifiedWallet: Wallet,
  ): string {
    if (queryAddress) {
      if (!walletContainsAddress(verifiedWallet, queryAddress)) {
        throw new ForbiddenException(
          'address does not match the verified wallet address.',
        );
      }

      return queryAddress;
    }

    return getVerifiedWalletAddressFromWallet(verifiedWallet);
  }

  async updateOrderByHash(
    updateTxStatusDto: UpdateTxStatusDto,
  ): Promise<SwapOrders | null> {
    const order = await this.swapOrderRepository.updateOrderStatus(
      updateTxStatusDto.txHash,
      updateTxStatusDto.orderStatus,
    );
    this.triggerPortfolioRefresh(order, updateTxStatusDto.orderStatus);
    return order;
  }

  async updateOrderById(
    id: string,
    orderStatus: SwapOrderStatus,
  ): Promise<SwapOrders | null> {
    const order = await this.swapOrderRepository.updateOrderStatusById(
      id,
      orderStatus,
    );
    this.triggerPortfolioRefresh(order, orderStatus);
    return order;
  }

  private triggerPortfolioRefresh(
    order: SwapOrders | null,
    status: SwapOrderStatus,
  ): void {
    if (!order || !SUCCESS_STATUSES.includes(status) || !order.deviceId) {
      return;
    }

    const stellarSource = isStellarAddress(order.walletAddress);
    const address = stellarSource ? order.toAddress : order.walletAddress;
    if (!address || isStellarAddress(address)) {
      return;
    }

    const chains = stellarSource
      ? [order.toChain].filter(Boolean)
      : [...new Set([order.fromChain, order.toChain].filter(Boolean))];

    this.portfolioService
      .refreshPortfolio(order.deviceId.toString(), address, chains)
      .catch((err) =>
        this.logger.error('portfolio refresh trigger failed', {
          txHash: order.txHash,
          err,
        }),
      );
  }
}

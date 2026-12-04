import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { BridgeRepository } from './repositories/bridge.repository';
import { BridgeTransfer } from './types/bridge-transfer.type';
import { BridgeStatus } from './types/bridge-status.type';
import { BridgeDirection } from './types/bridge-direction.type';
import { EvmSourceChain } from './evm/evm-source-chain';
import { FirebaseNotificationService } from '../notification/firebase/notification.service';
import { PortfolioService } from '../portfolio/portfolio.service';

const CHAIN_LABELS: Record<string, string> = {
  [EvmSourceChain.SEPOLIA]: 'Sepolia',
  [EvmSourceChain.ARBITRUM_SEPOLIA]: 'Arbitrum Sepolia',
  [EvmSourceChain.BASE_SEPOLIA]: 'Base Sepolia',
  [EvmSourceChain.OPTIMISM_SEPOLIA]: 'OP Sepolia',
  [EvmSourceChain.AVALANCHE_FUJI]: 'Avalanche Fuji',
  [EvmSourceChain.ARBITRUM]: 'Arbitrum',
};

const PORTFOLIO_CHAINS: Partial<Record<string, string>> = {
  [EvmSourceChain.ARBITRUM]: 'ARB',
};

@Injectable()
export class BridgeNotifierService implements OnModuleInit {
  private readonly logger = new Logger(BridgeNotifierService.name);

  constructor(
    private readonly repository: BridgeRepository,
    @Optional() private readonly notifications?: FirebaseNotificationService,
    @Optional() private readonly portfolio?: PortfolioService,
  ) {}

  onModuleInit(): void {
    this.repository.onFinalStatus((transfer) => {
      void this.handleFinal(transfer.id);
    });
  }

  async handleFinal(id: string): Promise<void> {
    try {
      const transfer = await this.repository.claimFinalNotification(id);
      if (!transfer) return;
      await Promise.allSettled([
        this.notify(transfer),
        this.refreshPortfolio(transfer),
      ]);
    } catch (error: any) {
      this.logger.error(
        `Bridge final notification ${id} failed: ${error?.message ?? error}`,
      );
    }
  }

  private evmChain(transfer: BridgeTransfer): string {
    return transfer.direction === BridgeDirection.STELLAR_TO_EVM
      ? (transfer.destinationChain ?? EvmSourceChain.SEPOLIA)
      : (transfer.sourceChain ?? EvmSourceChain.SEPOLIA);
  }

  private route(transfer: BridgeTransfer): string {
    const evm = CHAIN_LABELS[this.evmChain(transfer)] ?? 'EVM';
    return transfer.direction === BridgeDirection.STELLAR_TO_EVM
      ? `Stellar → ${evm}`
      : `${evm} → Stellar`;
  }

  private async notify(transfer: BridgeTransfer): Promise<void> {
    if (!this.notifications || !transfer.deviceFcmToken) return;
    const completed = transfer.status === BridgeStatus.COMPLETED;
    await this.notifications.sendNotification(transfer.deviceFcmToken, {
      title: completed
        ? `Bridge Completed: ${transfer.minimumReceived} USDC`
        : `Bridge Failed: ${transfer.amount} USDC`,
      body: this.route(transfer),
      data: {
        type: 'bridge',
        bridgeId: transfer.id,
        status: transfer.status,
        network: PORTFOLIO_CHAINS[this.evmChain(transfer)] ?? this.evmChain(transfer),
        txHash: transfer.destinationTxHash ?? transfer.sourceTxHash ?? '',
      },
    });
  }

  private async refreshPortfolio(transfer: BridgeTransfer): Promise<void> {
    if (
      !this.portfolio ||
      transfer.status !== BridgeStatus.COMPLETED ||
      !transfer.deviceId
    ) {
      return;
    }
    const chain = PORTFOLIO_CHAINS[this.evmChain(transfer)];
    if (!chain) return;
    await this.portfolio.refreshPortfolio(
      String(transfer.deviceId),
      transfer.evmAddress,
      [chain],
    );
  }
}

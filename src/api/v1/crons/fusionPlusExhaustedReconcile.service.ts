import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ExhaustedOrderService } from '../swapOrders/exhaustedOrder.service';
import { swapProvider } from '../common/enums/chain.enum';
import { InchService } from '../swap/1inch/1inch.service';

const RECONCILE_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

@Injectable()
export class FusionPlusExhaustedReconcilerService {
  private readonly logger = new Logger(
    FusionPlusExhaustedReconcilerService.name,
  );
  private isRunning = false;

  constructor(
    private readonly exhaustedOrderService: ExhaustedOrderService,
    private readonly inchService: InchService,
  ) {}

  @Cron('*/30 * * * *', { name: 'fusion-plus-exhausted-reconciler' })
  async poll(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn(
        'fusion+ exhausted reconciliation previous run still in progress, skipping.',
      );
      return;
    }

    this.isRunning = true;
    try {
      const since = new Date(Date.now() - RECONCILE_WINDOW_MS);
      const pending = await this.exhaustedOrderService.findPendingSince(
        swapProvider.ONEINCH_FUSION_PLUS,
        since,
      );
      if (!pending.length) return;

      this.logger.log(
        `fusion+ reconciliation processing ${pending.length} exhausted order(s)`,
      );
      for (const order of pending) {
        try {
          const resumed = await this.inchService.resumeSecretRevealPolling(
            order.txHash,
          );
          if (!resumed) {
            this.logger.warn(
              `[${order.txHash}] fusion+ reconciliation could not resume (no secret state in redis), checking status only`,
            );
            await this.inchService.reconcileExhaustedOrderStatus(order.txHash);
          }
        } catch (err) {
          this.logger.error(
            `[${order.txHash}] fusion+ reconciliation failed`,
            err,
          );
        }
      }
    } finally {
      this.isRunning = false;
    }
  }
}

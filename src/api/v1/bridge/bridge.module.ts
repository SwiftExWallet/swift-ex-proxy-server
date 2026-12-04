import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  BRIDGE_TRANSFER_MODEL,
  BridgeTransferSchema,
} from './schema/bridge-transfer.schema';
import { BridgeController } from './bridge.controller';
import { BridgeService } from './bridge.service';
import { BridgeRepository } from './repositories/bridge.repository';
import { EvmService } from './evm/evm.service';
import { StellarService } from './stellar/stellar.service';
import { CircleService } from './circle/circle.service';
import { StellarToEvmService } from './stellar-to-evm.service';
import { BridgeNotifierService } from './bridge-notifier.service';
import { PortfolioModule } from '../portfolio/portfolio.module';
import { FirebaseNotificationService } from '../notification/firebase/notification.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: BRIDGE_TRANSFER_MODEL, schema: BridgeTransferSchema },
    ]),
    PortfolioModule,
  ],
  controllers: [BridgeController],

  providers: [
    BridgeService,
    BridgeRepository,
    EvmService,
    StellarService,
    CircleService,
    StellarToEvmService,
    FirebaseNotificationService,
    BridgeNotifierService,
  ],
  exports: [BridgeService, BridgeRepository],
})
export class BridgeModule {}

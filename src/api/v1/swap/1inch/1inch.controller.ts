import {
  Body,
  Controller,
  Post,
  Get,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { InchSwapQuoteDto } from '../dto/swapQuote';
import { InchService } from './1inch.service';
import { FusionOrderDto } from '../dto/fusionOrder';
import { FusionPermit2PrepareDto } from '../dto/fusionPermit2.dto';
import { SubmitOrderDto } from '../dto/submitOrder';
import {
  failClosedRateLimits,
  RateLimit,
  rateLimitByIpAndDevice,
  rateLimitByIpDeviceAndWallet,
} from '../../common/decorators/rate-limit.decorator';
import { FusionPlusSwapQuoteDto } from '../dto/fusionPlusSwapQuote';
import { FusionPlusOrderDto } from '../dto/fusionPlusOrder';
import { InchOrderStatusDto } from '../dto/1inchsOrderStatus';
import { FusionNativeService } from './1inch.fusion.native.swap.service';
import { ConfirmSwapOrderDto } from '../dto/prepareTxDto';
import { NotificationDto } from '../../notification/dto/notification.dto';
import { CustomNotificationOriginGuard } from '../../common/guard/custom-notification-origin.guard';
import {
  BodySizeLimit,
  BODY_SIZE_LIMITS,
} from '../../common/decorators/body-size-limit.decorator';

@Controller('api/v1/swap/1inch')
export class inchController {
  constructor(
    private readonly inchService: InchService,
    private readonly fusionNativeService: FusionNativeService,
  ) {}

  @Post('/getSwapQuote')
  @BodySizeLimit(BODY_SIZE_LIMITS.standard, 'inch-swap-quote')
  // @RateLimit(
  //   ...rateLimitByIpDeviceAndWallet('inch-swap-quote', {
  //     ip: 60,
  //     device: 30,
  //     wallet: 30,
  //   }),
  // )
  async getQuote(@Req() req: any, @Body() swapQuote: InchSwapQuoteDto) {
    const data = await this.inchService.getSwapQuote(swapQuote, req.wallet);
    return data;
  }

  @Post('/fusion-plus/getSwapQuote')
  @BodySizeLimit(BODY_SIZE_LIMITS.standard, 'inch-fusion-plus-quote')
  // @RateLimit(
  //   ...rateLimitByIpDeviceAndWallet('inch-fusion-plus-quote', {
  //     ip: 60,
  //     device: 30,
  //     wallet: 30,
  //   }),
  // )
  async getFusionPlusQuote(
    @Req() req: any,
    @Body() swapQuote: FusionPlusSwapQuoteDto,
  ) {
    const data = await this.inchService.getFusionPlusSwapQuote(
      swapQuote,
      req.wallet,
    );
    return data;
  }

  @Post('/buildFusionOrder')
  @BodySizeLimit(
    BODY_SIZE_LIMITS.providerOrderPayload,
    'inch-build-fusion-order',
  )
  // @RateLimit(
  //   ...rateLimitByIpDeviceAndWallet('inch-build-fusion-order', {
  //     ip: 30,
  //     device: 15,
  //     wallet: 15,
  //   }),
  // )
  async createFusionOrder(
    @Req() req: any,
    @Body() fusionOrder: FusionOrderDto,
  ) {
    const data = await this.inchService.buildFusionOrder(
      fusionOrder,
      req.wallet,
    );
    return data;
  }

  // Permit2 step before buildFusionOrder: says whether to approve Permit2, sign a
  // PermitSingle, or keep the router-approval flow.
  @Post('/fusion/permit2')
  @BodySizeLimit(BODY_SIZE_LIMITS.standard, 'inch-fusion-permit2')
  async prepareFusionPermit2(
    @Req() req: any,
    @Body() body: FusionPermit2PrepareDto,
  ) {
    return this.inchService.prepareFusionPermit2(body, req.wallet);
  }

  @Post('/buildFusionPlusOrder')
  @BodySizeLimit(BODY_SIZE_LIMITS.standard, 'inch-build-fusion-plus-order')
  // @RateLimit(
  //   ...failClosedRateLimits(
  //     rateLimitByIpDeviceAndWallet('inch-build-fusion-plus-order', {
  //       ip: 30,
  //       device: 15,
  //       wallet: 15,
  //     }),
  //   ),
  // )
  async createFusionPlusOrder(
    @Req() req: any,
    @Body() fusionPlusOrder: FusionPlusOrderDto,
  ) {
    const data = await this.inchService.buildFusionPlusOrder(
      fusionPlusOrder,
      req.wallet,
    );
    return data;
  }

  @Post('/submitOrder')
  @BodySizeLimit(BODY_SIZE_LIMITS.providerOrderPayload, 'inch-submit-order')
  // @RateLimit(
  //   ...rateLimitByIpDeviceAndWallet('inch-submit-order', {
  //     ip: 20,
  //     device: 10,
  //     wallet: 10,
  //   }),
  // )
  async submitOrder(@Req() req: any, @Body() submitOrderDto: SubmitOrderDto) {
    const data = await this.inchService.submitFusionOrder(
      req.device,
      submitOrderDto,
      req.wallet,
    );
    return data;
  }

  @Post('/submitFusionPlusOrder')
  @BodySizeLimit(
    BODY_SIZE_LIMITS.providerOrderPayload,
    'inch-submit-fusion-plus-order',
  )
  // @RateLimit(
  //   ...failClosedRateLimits(
  //     rateLimitByIpDeviceAndWallet('inch-submit-fusion-plus-order', {
  //       ip: 20,
  //       device: 10,
  //       wallet: 10,
  //     }),
  //   ),
  // )
  async submitFusionPlusOrder(
    @Req() req: any,
    @Body() submitOrderDto: SubmitOrderDto,
  ) {
    const data = await this.inchService.submitFusionPlusOrder(
      req.device,
      submitOrderDto,
      req.wallet,
    );
    return data;
  }

  @Get('/orderStatus')
  // @RateLimit(
  //   ...rateLimitByIpDeviceAndWallet('inch-order-status', {
  //     ip: 60,
  //     device: 30,
  //     wallet: 30,
  //   }),
  // )
  async orderStatus(
    @Req() req: any,
    @Query() inchOrderStatusDto: InchOrderStatusDto,
  ) {
    const data = await this.inchService.orderStatus(
      inchOrderStatusDto,
      req.wallet,
    );
    return data;
  }

  @Post('/buildFusionPlusNativeOrder')
  @BodySizeLimit(
    BODY_SIZE_LIMITS.providerOrderPayload,
    'inch-build-fusion-plus-native-order',
  )
  // @RateLimit(
  //   ...failClosedRateLimits(
  //     rateLimitByIpDeviceAndWallet('inch-build-fusion-plus-native-order', {
  //       ip: 30,
  //       device: 15,
  //       wallet: 15,
  //     }),
  //   ),
  // )
  async buildFusionPlusNativeOrder(
    @Req() req: any,
    @Body() body: FusionPlusSwapQuoteDto,
  ) {
    return await this.fusionNativeService.createSwapOrder(body, req.wallet);
  }

  @Post('/submitFusionPlusNativeOrder')
  @BodySizeLimit(
    BODY_SIZE_LIMITS.simple,
    'inch-submit-fusion-plus-native-order',
  )
  // @RateLimit(
  //   ...failClosedRateLimits(
  //     rateLimitByIpDeviceAndWallet('inch-submit-fusion-plus-native-order', {
  //       ip: 20,
  //       device: 10,
  //       wallet: 10,
  //     }),
  //   ),
  // )
  async confirmOrder(
    @Req() req: any,
    @Body() confirmSwapOrderDto: ConfirmSwapOrderDto,
  ) {
    return this.fusionNativeService.confirmSwapOrder(
      confirmSwapOrderDto,
      req.wallet,
    );
  }

  @Post('/customNotification')
  @UseGuards(CustomNotificationOriginGuard)
  @BodySizeLimit(BODY_SIZE_LIMITS.notification, 'custom-notification')
  // @RateLimit(
  //   ...rateLimitByIpAndDevice('custom-notification-minute', {
  //     ip: 10,
  //     device: 10,
  //   }),
  //   ...rateLimitByIpAndDevice(
  //     'custom-notification-hour',
  //     {
  //       ip: 50,
  //       device: 50,
  //     },
  //     3600,
  //   ),
  // )
  async customNotification(
    @Req() req: any,
    @Body() notification: NotificationDto,
  ) {
    return await this.inchService.fireCustomNotification(
      req.device,
      notification,
    );
  }
}

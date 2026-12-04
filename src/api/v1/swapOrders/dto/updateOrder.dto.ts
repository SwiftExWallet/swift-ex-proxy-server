import {
  IsString,
  IsEnum,
  IsOptional,
  IsNotEmpty,
  ValidateIf,
  Matches,
  IsNumber,
} from 'class-validator';
import { Transform } from 'class-transformer';
import {} from '../schema/swapOrder.schema';
import { SwapNetwork, swapProvider } from '../../common/enums/chain.enum';
import {
  SwapOrderStatus as OrderStatus,
  OrderTxType,
} from '../../common/enums/order.enum';
import { ValidWalletType } from '../../common/enums/wallet-type.enum';
import { PaginationDto } from './pagination.dto';

const SWAP_NETWORK_ALIASES: Record<string, SwapNetwork> = {
  BNB: SwapNetwork.BSC,
  AVA: SwapNetwork.AVAX,
  BAS: SwapNetwork.BASE,
  OP: SwapNetwork.OPT,
  STELLAR: SwapNetwork.STR,
};

const normalizeSwapNetwork = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string') return value;
  const upper = value.trim().toUpperCase();
  return SWAP_NETWORK_ALIASES[upper] ?? upper;
};

export class StoreSwapOrderDto {
  @ValidateIf(
    (o) =>
      o.provider === swapProvider.ONEINCH_FUSION ||
      o.provider === swapProvider.ONEINCH_FUSION_PLUS,
  )
  @IsString({
    message: 'quoteId must be a string',
  })
  @IsNotEmpty({
    message: 'quoteId is required for this provider',
  })
  quoteId: string;

  @IsString()
  @IsNotEmpty()
  txHash: string;

  @IsNotEmpty()
  @IsEnum(swapProvider)
  provider: swapProvider;

  @IsString()
  @IsOptional()
  walletAddress: string;

  @IsString()
  @IsOptional()
  fromAddress?: string;

  @IsString()
  @IsOptional()
  toAddress?: string;

  @Transform(normalizeSwapNetwork)
  @IsString()
  @IsNotEmpty()
  @IsEnum(SwapNetwork)
  fromChain: SwapNetwork;

  @Transform(normalizeSwapNetwork)
  @IsString()
  @IsNotEmpty()
  @IsEnum(SwapNetwork)
  toChain: SwapNetwork;

  @IsString()
  @IsNotEmpty()
  fromToken: string;

  @IsString()
  @IsNotEmpty()
  toToken: string;

  @IsString()
  @IsNotEmpty()
  amountIn: string;

  @IsString()
  @IsNotEmpty()
  amountOut: string;

  @IsEnum(OrderTxType)
  @IsOptional()
  txType: OrderTxType;

  @IsEnum(OrderStatus)
  @IsOptional()
  status?: OrderStatus;

  @IsString()
  @IsOptional()
  encryptedFusionSecrets?: string;

  @IsString({ message: 'memo must be a string' })
  @IsOptional()
  memo?: string;

  @IsNumber()
  @IsOptional()
  usdValue?: number;

  @IsString()
  @IsOptional()
  depositAddress?: string;
}

export class MultiChainWalletAddressDto {
  @IsOptional()
  @Matches(
    /^0x[a-fA-F0-9]{40}$|^G[A-Z0-9]{55}$|^[A-Z0-9]{1,12}-G[A-Z0-9]{55}$/,
    { message: 'Invalid wallet address format' },
  )
  address: string;
}

export class OrderByWalletQueryDto extends PaginationDto {
  @IsOptional()
  @Matches(
    /^0x[a-fA-F0-9]{40}$|^G[A-Z0-9]{55}$|^[A-Z0-9]{1,12}-G[A-Z0-9]{55}$/,
    { message: 'Invalid wallet address format' },
  )
  address: string;
}

export class BridgeTxStatusDto {
  @IsString()
  @IsNotEmpty()
  txHash: string;

  @IsString()
  @IsNotEmpty()
  @IsEnum(ValidWalletType || SwapNetwork)
  walletType: ValidWalletType | SwapNetwork;

  @IsString()
  @IsNotEmpty()
  @IsEnum(swapProvider)
  provider: swapProvider;
}

export class UpdateTxStatusDto {
  @IsString()
  @IsNotEmpty()
  txHash: string;

  @IsString()
  @IsNotEmpty()
  @IsEnum(OrderStatus)
  orderStatus: OrderStatus;
}

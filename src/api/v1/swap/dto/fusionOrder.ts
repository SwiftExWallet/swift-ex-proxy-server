import {
  IsEthereumAddress,
  IsNotEmpty,
  IsEnum,
  IsString,
  IsOptional,
  IsBoolean,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SwapNetwork } from '../../common/enums/chain.enum';
import {
  FusionEip2612SignatureDto,
  FusionPermit2SignatureDto,
} from './fusionPermit2.dto';

export class FusionOrderDto {
  @IsNotEmpty()
  @IsEnum(SwapNetwork)
  chain!: SwapNetwork;

  @IsNotEmpty()
  quote!: any;

  @IsNotEmpty()
  @IsEthereumAddress()
  tokenIn!: string;

  @IsNotEmpty()
  @IsEthereumAddress()
  tokenOut!: string;

  @IsOptional()
  @IsEthereumAddress()
  walletAddress!: string;

  @IsNotEmpty()
  @IsString()
  amount!: string;

  @IsOptional()
  @IsBoolean()
  usePermit2?: boolean;

  @IsOptional()
  @ValidateNested()
  @Type(() => FusionPermit2SignatureDto)
  permit2?: FusionPermit2SignatureDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => FusionEip2612SignatureDto)
  eip2612?: FusionEip2612SignatureDto;
}

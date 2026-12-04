import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';

export class SoroswapQuoteDto {
  @IsString()
  @IsNotEmpty()
  assetIn: string;

  @IsString()
  @IsNotEmpty()
  assetOut: string;

  @IsString()
  @Matches(/^\d+(\.\d+)?$/)
  amount: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  slippageBps?: number;
}

export class BroadcastSoroswapDto {
  @IsString()
  @IsNotEmpty()
  signedXdr: string;
}
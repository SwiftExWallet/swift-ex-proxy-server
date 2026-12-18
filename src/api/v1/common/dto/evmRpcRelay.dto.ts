import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsPositive,
  IsString,
  MaxLength,
} from 'class-validator';

export class EvmRpcRelayDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  method: string;

  @IsArray()
  @ArrayMaxSize(4)
  params: unknown[];

  @IsInt()
  @IsPositive()
  chainId: number;
}

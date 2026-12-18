import {
  IsEnum,
  IsEthereumAddress,
  IsNotEmpty,
  IsOptional,
  Matches,
} from 'class-validator';
import { SwapNetwork } from '../../common/enums/chain.enum';

const UINT = /^\d{1,78}$/;

export class FusionPermit2PrepareDto {
  @IsNotEmpty()
  @IsEnum(SwapNetwork)
  chain!: SwapNetwork;

  @IsNotEmpty()
  @IsEthereumAddress()
  tokenIn!: string;

  @Matches(UINT, { message: 'amount must be an integer string' })
  amount!: string;

  @IsOptional()
  @IsEthereumAddress()
  walletAddress!: string;
}

export class FusionEip2612SignatureDto {
  @Matches(/^0x[0-9a-fA-F]{128}([0-9a-fA-F]{2})?$/, {
    message: 'signature must be a 64 or 65 byte hex string',
  })
  signature!: string;

  @Matches(UINT)
  value!: string;

  @Matches(UINT)
  nonce!: string;

  @Matches(UINT)
  deadline!: string;
}

export class FusionPermit2SignatureDto {
  @Matches(/^0x[0-9a-fA-F]{128}([0-9a-fA-F]{2})?$/, {
    message: 'signature must be a 64 or 65 byte hex string',
  })
  signature!: string;

  @Matches(UINT)
  amount!: string;

  @Matches(UINT)
  expiration!: string;

  @Matches(UINT)
  nonce!: string;

  @Matches(UINT)
  sigDeadline!: string;
}

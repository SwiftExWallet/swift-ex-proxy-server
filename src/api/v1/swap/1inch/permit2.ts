import { BadRequestException } from '@nestjs/common';
import { AbiCoder, Signature, getAddress, verifyTypedData } from 'ethers';
import { ONE_INCH_LIMIT_ORDER_V4 } from '@1inch/fusion-sdk';

export const PERMIT2_ADDRESS = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
export const PERMIT2_SPENDER = getAddress(ONE_INCH_LIMIT_ORDER_V4);
export const NATIVE_TOKEN_ADDRESS =
  '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';

export const PERMIT2_ABI = [
  'function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
];
export const ERC20_APPROVE_ABI = [
  'function approve(address spender, uint256 amount) returns (bool)',
];

export const PERMIT_SINGLE_TYPES = {
  PermitSingle: [
    { name: 'details', type: 'PermitDetails' },
    { name: 'spender', type: 'address' },
    { name: 'sigDeadline', type: 'uint256' },
  ],
  PermitDetails: [
    { name: 'token', type: 'address' },
    { name: 'amount', type: 'uint160' },
    { name: 'expiration', type: 'uint48' },
    { name: 'nonce', type: 'uint48' },
  ],
};

const MAX_UINT160 = (1n << 160n) - 1n;
const MAX_UINT48 = (1n << 48n) - 1n;

export interface PermitSingleValues {
  token: string;
  amount: bigint;
  expiration: bigint;
  nonce: bigint;
  sigDeadline: bigint;
}

export function buildPermitSingleTypedData(
  chainId: number,
  values: PermitSingleValues,
) {
  return {
    domain: {
      name: 'Permit2',
      chainId,
      verifyingContract: PERMIT2_ADDRESS,
    },
    types: PERMIT_SINGLE_TYPES,
    primaryType: 'PermitSingle' as const,
    message: {
      details: {
        token: getAddress(values.token),
        amount: values.amount.toString(),
        expiration: values.expiration.toString(),
        nonce: values.nonce.toString(),
      },
      spender: PERMIT2_SPENDER,
      sigDeadline: values.sigDeadline.toString(),
    },
  };
}

export function verifyPermit2Signature(
  chainId: number,
  owner: string,
  values: PermitSingleValues,
  signature: string,
): void {
  if (
    values.amount <= 0n ||
    values.amount > MAX_UINT160 ||
    values.expiration > MAX_UINT48 ||
    values.nonce > MAX_UINT48
  ) {
    throw new BadRequestException('Invalid Permit2 values');
  }
  const { domain, types, message } = buildPermitSingleTypedData(
    chainId,
    values,
  );
  let signer: string;
  try {
    signer = verifyTypedData(domain, types, message, signature);
  } catch {
    throw new BadRequestException('Invalid Permit2 signature');
  }
  if (getAddress(signer) !== getAddress(owner)) {
    throw new BadRequestException('Permit2 signature is not from the wallet');
  }
}

export function encodePermit2Permit(
  owner: string,
  values: PermitSingleValues,
  signature: string,
): string {
  const compact = Signature.from(signature).compactSerialized;
  return AbiCoder.defaultAbiCoder().encode(
    [
      'address',
      'tuple(tuple(address token,uint160 amount,uint48 expiration,uint48 nonce) details,address spender,uint256 sigDeadline)',
      'bytes',
    ],
    [
      getAddress(owner),
      [
        [
          getAddress(values.token),
          values.amount,
          values.expiration,
          values.nonce,
        ],
        PERMIT2_SPENDER,
        values.sigDeadline,
      ],
      compact,
    ],
  );
}

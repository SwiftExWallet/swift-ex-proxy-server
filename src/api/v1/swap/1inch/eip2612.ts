import { BadRequestException } from '@nestjs/common';
import {
  AbiCoder,
  Interface,
  Signature,
  TypedDataEncoder,
  getAddress,
  id,
  verifyTypedData,
} from 'ethers';
import { PERMIT2_SPENDER } from './permit2';

export const EIP2612_SPENDER = PERMIT2_SPENDER;

export const EIP2612_PERMIT_TYPES = {
  Permit: [
    { name: 'owner', type: 'address' },
    { name: 'spender', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
};
export const EIP2612_PERMIT_TYPEHASH = id(
  'Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)',
);

const TOKEN_IFACE = new Interface([
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function PERMIT_TYPEHASH() view returns (bytes32)',
  'function name() view returns (string)',
  'function version() view returns (string)',
  'function nonces(address owner) view returns (uint256)',
  'function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)',
]);

export interface Eip2612Domain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: string;
}

export interface Eip2612Values {
  owner: string;
  value: bigint;
  nonce: bigint;
  deadline: bigint;
}

interface CallProvider {
  call(tx: { to: string; data: string }): Promise<string>;
}

async function read(
  provider: CallProvider,
  token: string,
  fn: string,
  args: unknown[] = [],
): Promise<any[] | null> {
  try {
    const raw = await provider.call({
      to: token,
      data: TOKEN_IFACE.encodeFunctionData(fn, args),
    });
    if (!raw || raw === '0x') return null;
    return [...TOKEN_IFACE.decodeFunctionResult(fn, raw)];
  } catch {
    return null;
  }
}

export async function readEip2612Domain(
  provider: CallProvider,
  token: string,
  chainId: number,
): Promise<Eip2612Domain | null> {
  const verifyingContract = getAddress(token);
  const [separator, typehash, nonce] = await Promise.all([
    read(provider, verifyingContract, 'DOMAIN_SEPARATOR'),
    read(provider, verifyingContract, 'PERMIT_TYPEHASH'),
    read(provider, verifyingContract, 'nonces', [verifyingContract]),
  ]);
  if (!separator || !nonce) return null;
  if (typehash && typehash[0] !== EIP2612_PERMIT_TYPEHASH) return null;

  const [eip712, name, version] = await Promise.all([
    read(provider, verifyingContract, 'eip712Domain'),
    read(provider, verifyingContract, 'name'),
    read(provider, verifyingContract, 'version'),
  ]);
  const names = new Set<string>();
  const versions = new Set<string>(['1', '2']);
  if (eip712) {
    names.add(String(eip712[1]));
    versions.add(String(eip712[2]));
  }
  if (name) names.add(String(name[0]));
  if (version) versions.add(String(version[0]));

  for (const n of names) {
    for (const v of versions) {
      const domain = { name: n, version: v, chainId, verifyingContract };
      if (TypedDataEncoder.hashDomain(domain) === separator[0]) return domain;
    }
  }
  return null;
}

export async function readEip2612Nonce(
  provider: CallProvider,
  token: string,
  owner: string,
): Promise<bigint | null> {
  const r = await read(provider, getAddress(token), 'nonces', [
    getAddress(owner),
  ]);
  return r ? BigInt(r[0]) : null;
}

export function buildEip2612TypedData(
  domain: Eip2612Domain,
  values: Eip2612Values,
) {
  return {
    domain,
    types: EIP2612_PERMIT_TYPES,
    primaryType: 'Permit' as const,
    message: {
      owner: getAddress(values.owner),
      spender: EIP2612_SPENDER,
      value: values.value.toString(),
      nonce: values.nonce.toString(),
      deadline: values.deadline.toString(),
    },
  };
}

export function verifyEip2612Signature(
  domain: Eip2612Domain,
  values: Eip2612Values,
  signature: string,
): void {
  const { types, message } = buildEip2612TypedData(domain, values);
  let signer: string;
  try {
    signer = verifyTypedData(domain, types, message, signature);
  } catch {
    throw new BadRequestException('Invalid permit signature');
  }
  if (getAddress(signer) !== getAddress(values.owner)) {
    throw new BadRequestException('Permit signature is not from the wallet');
  }
}

export function encodeEip2612Permit(
  values: Eip2612Values,
  signature: string,
): string {
  const sig = Signature.from(signature);
  return AbiCoder.defaultAbiCoder().encode(
    ['address', 'address', 'uint256', 'uint256', 'uint8', 'bytes32', 'bytes32'],
    [
      getAddress(values.owner),
      EIP2612_SPENDER,
      values.value,
      values.deadline,
      sig.v,
      sig.r,
      sig.s,
    ],
  );
}

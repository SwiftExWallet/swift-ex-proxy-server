import { BadRequestException } from '@nestjs/common';
import { ChainEnum } from '../common/enums/chain.enum';

export const RELAY_READ_METHODS: ReadonlySet<string> = new Set([
  'eth_chainId',
  'net_version',
  'eth_blockNumber',
  'eth_getBalance',
  'eth_getTransactionCount',
  'eth_call',
  'eth_estimateGas',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  'eth_feeHistory',
  'eth_getBlockByNumber',
  'eth_getBlockByHash',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
  'eth_getCode',
  'eth_getLogs',
]);

export const RELAY_CHAINS: ReadonlySet<string> = new Set([
  ChainEnum.ETH,
  ChainEnum.BSC,
  ChainEnum.BNB,
  ChainEnum.POL,
  ChainEnum.MATIC,
  ChainEnum.ARB,
  ChainEnum.OPT,
  ChainEnum.BASE,
  ChainEnum.AVAX,
]);

export const MAX_LOGS_BLOCK_RANGE = 5000;

const HEX_QUANTITY = /^0x[0-9a-fA-F]{1,64}$/;

export function assertRelayChain(chain: string): ChainEnum {
  const key = String(chain ?? '').toLowerCase();
  if (!RELAY_CHAINS.has(key)) {
    throw new BadRequestException('Unsupported chain for RPC relay');
  }
  return key as ChainEnum;
}

export function assertRelayRequest(method: string, params: unknown[]): void {
  if (!RELAY_READ_METHODS.has(method)) {
    throw new BadRequestException('RPC method not allowed');
  }
  if (method === 'eth_getLogs') assertLogsFilter(params?.[0]);
}

function assertLogsFilter(filter: unknown): void {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
    throw new BadRequestException('eth_getLogs needs a filter object');
  }
  const f = filter as Record<string, unknown>;
  if (
    typeof f.blockHash === 'string' &&
    f.fromBlock === undefined &&
    f.toBlock === undefined
  ) {
    return;
  }
  if (
    typeof f.fromBlock !== 'string' ||
    typeof f.toBlock !== 'string' ||
    !HEX_QUANTITY.test(f.fromBlock) ||
    !HEX_QUANTITY.test(f.toBlock)
  ) {
    throw new BadRequestException(
      'eth_getLogs needs hex fromBlock and toBlock',
    );
  }
  const from = BigInt(f.fromBlock);
  const to = BigInt(f.toBlock);
  if (to < from || to - from > BigInt(MAX_LOGS_BLOCK_RANGE)) {
    throw new BadRequestException(
      `eth_getLogs block range must be 0-${MAX_LOGS_BLOCK_RANGE} blocks`,
    );
  }
}

export interface RelayRpcResponse {
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

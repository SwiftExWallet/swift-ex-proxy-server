import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ChainEnum } from '../common/enums/chain.enum';
import { EvmService } from './evm.service';
import { EvmController } from './evm.controller';
import { MAX_LOGS_BLOCK_RANGE } from './evm-rpc-relay';

describe('EVM read-only RPC relay', () => {
  const provider = { _send: jest.fn() };
  const providerService = { getProvider: jest.fn(), getContract: jest.fn() };
  let service: EvmService;

  // eth_chainId answer first, then the relayed call.
  const answer = (chainIdHex: string, payload: Record<string, unknown>) => {
    provider._send.mockImplementation((body: { method: string }) =>
      Promise.resolve(
        body.method === 'eth_chainId'
          ? [{ jsonrpc: '2.0', id: 1, result: chainIdHex }]
          : [{ jsonrpc: '2.0', id: 1, ...payload }],
      ),
    );
  };

  beforeEach(() => {
    jest.clearAllMocks();
    providerService.getProvider.mockReturnValue(provider);
    service = new EvmService(providerService as any, {} as any, {} as any);
  });

  it('relays an allowlisted read and returns the raw result', async () => {
    answer('0x1', { result: '0x1bc16d674ec80000' });
    await expect(
      service.relayRpc('eth', {
        method: 'eth_getBalance',
        params: ['0x1111111111111111111111111111111111111111', 'latest'],
        chainId: 1,
      }),
    ).resolves.toEqual({ result: '0x1bc16d674ec80000' });
    expect(provider._send).toHaveBeenLastCalledWith({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getBalance',
      params: ['0x1111111111111111111111111111111111111111', 'latest'],
    });
  });

  it('passes a JSON-RPC error (revert) through unchanged', async () => {
    answer('0xa4b1', {
      error: { code: 3, message: 'execution reverted', data: '0x08c379a0' },
    });
    await expect(
      service.relayRpc('arb', {
        method: 'eth_call',
        params: [{}, 'latest'],
        chainId: 42161,
      }),
    ).resolves.toEqual({
      error: { code: 3, message: 'execution reverted', data: '0x08c379a0' },
    });
  });

  it.each([
    'eth_sendRawTransaction',
    'eth_sign',
    'personal_sign',
    'debug_traceCall',
  ])('refuses %s', async (method) => {
    answer('0x1', { result: '0x' });
    await expect(
      service.relayRpc('eth', { method, params: [], chainId: 1 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(provider._send).not.toHaveBeenCalled();
  });

  it('refuses a chainId that does not match the backend network', async () => {
    answer('0x1', { result: '0x10' });
    await expect(
      service.relayRpc('eth', {
        method: 'eth_blockNumber',
        params: [],
        chainId: 11155111,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(provider._send).toHaveBeenCalledTimes(1); // only eth_chainId
  });

  it('caches the backend chain id per chain', async () => {
    answer('0x38', { result: '0x10' });
    await service.relayRpc('bsc', {
      method: 'eth_blockNumber',
      params: [],
      chainId: 56,
    });
    await service.relayRpc('bsc', {
      method: 'eth_blockNumber',
      params: [],
      chainId: 56,
    });
    const chainIdCalls = provider._send.mock.calls.filter(
      ([b]) => b.method === 'eth_chainId',
    );
    expect(chainIdCalls).toHaveLength(1);
  });

  it('maps bnb to the bsc provider', async () => {
    answer('0x38', { result: '0x10' });
    await service.relayRpc('bnb', {
      method: 'eth_blockNumber',
      params: [],
      chainId: 56,
    });
    expect(providerService.getProvider).toHaveBeenCalledWith(ChainEnum.BSC);
  });

  it.each(['solana', 'zksync', 'stellar', ''])(
    'refuses chain %p',
    async (chain) => {
      await expect(
        service.relayRpc(chain, {
          method: 'eth_blockNumber',
          params: [],
          chainId: 1,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  describe('eth_getLogs', () => {
    beforeEach(() => answer('0x1', { result: [] }));
    const logs = (filter: unknown) =>
      service.relayRpc('eth', {
        method: 'eth_getLogs',
        params: [filter],
        chainId: 1,
      });

    it('allows a bounded hex range', async () => {
      await expect(
        logs({
          fromBlock: '0x100',
          toBlock: `0x${(0x100 + MAX_LOGS_BLOCK_RANGE).toString(16)}`,
        }),
      ).resolves.toEqual({ result: [] });
    });
    it('allows a single blockHash', async () => {
      await expect(logs({ blockHash: '0xabc' })).resolves.toEqual({
        result: [],
      });
    });
    it.each([
      [
        {
          fromBlock: '0x0',
          toBlock: `0x${(MAX_LOGS_BLOCK_RANGE + 1).toString(16)}`,
        },
      ],
      [{ fromBlock: 'earliest', toBlock: 'latest' }],
      [{ fromBlock: '0x10' }],
      [{ fromBlock: '0x20', toBlock: '0x10' }],
      [undefined],
    ])('refuses %j', async (filter) => {
      await expect(logs(filter)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  it('turns a transport failure into 503', async () => {
    provider._send.mockRejectedValue(new Error('ECONNRESET'));
    await expect(
      service.relayRpc('eth', {
        method: 'eth_blockNumber',
        params: [],
        chainId: 1,
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('controller answers 200 with the relay result', async () => {
    const evmService = {
      relayRpc: jest.fn().mockResolvedValue({ result: '0x1' }),
    };
    const controller = new EvmController(evmService as any);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const body = { method: 'eth_chainId', params: [], chainId: 1 };
    await controller.relayRpc(res, 'eth', body);
    expect(evmService.relayRpc).toHaveBeenCalledWith('eth', body);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ result: '0x1' });
  });
});

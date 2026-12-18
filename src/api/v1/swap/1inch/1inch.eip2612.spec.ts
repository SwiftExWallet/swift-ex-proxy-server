import { BadRequestException, Logger } from '@nestjs/common';
import {
  AbiCoder,
  Interface,
  TypedDataEncoder,
  Wallet,
  getAddress,
  id,
} from 'ethers';
import { ChainId } from '../../common/enums/chain.enum';
import { InchService } from './1inch.service';
import { PERMIT2_ADDRESS } from './permit2';
import {
  EIP2612_SPENDER,
  Eip2612Domain,
  buildEip2612TypedData,
  encodeEip2612Permit,
  readEip2612Domain,
  verifyEip2612Signature,
} from './eip2612';

const TOKEN = getAddress('0x3c499c542cef5e3811e1192ce70d8cc03d5c3359');
const OUT = '0x3333333333333333333333333333333333333333';
const AMOUNT = 500_000n;
const chainId = Number(ChainId['POL']);
const now = () => BigInt(Math.floor(Date.now() / 1000));

const iface = new Interface([
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function PERMIT_TYPEHASH() view returns (bytes32)',
  'function name() view returns (string)',
  'function version() view returns (string)',
  'function nonces(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);

const DOMAIN: Eip2612Domain = {
  name: 'USD Coin',
  version: '2',
  chainId,
  verifyingContract: TOKEN,
};

interface TokenState {
  permit?: boolean; // has DOMAIN_SEPARATOR + nonces
  typehash?: string; // PERMIT_TYPEHASH() result, omitted = function missing
  separator?: string;
  nonce?: bigint;
  toRouter?: bigint;
}

function fakeProvider(state: TokenState) {
  return {
    getCode: jest.fn().mockResolvedValue('0x6080'),
    call: jest.fn(async (tx: { to: string; data: string }) => {
      await Promise.resolve();
      if (getAddress(tx.to) === PERMIT2_ADDRESS) throw new Error('no permit2');
      const fn = iface.parseTransaction({ data: tx.data })!.name;
      const out = (v: unknown[]) => iface.encodeFunctionResult(fn, v);
      switch (fn) {
        case 'allowance':
          return out([state.toRouter ?? 0n]);
        case 'DOMAIN_SEPARATOR':
          if (!state.permit) throw new Error('revert');
          return out([state.separator ?? TypedDataEncoder.hashDomain(DOMAIN)]);
        case 'nonces':
          if (!state.permit) throw new Error('revert');
          return out([state.nonce ?? 0n]);
        case 'PERMIT_TYPEHASH':
          if (!state.typehash) throw new Error('revert');
          return out([state.typehash]);
        case 'name':
          return out([DOMAIN.name]);
        case 'version':
          return out([DOMAIN.version]);
        default:
          throw new Error('revert');
      }
    }),
  };
}

describe('EIP-2612 helpers', () => {
  const owner = Wallet.createRandom();
  const values = () => ({
    owner: owner.address,
    value: AMOUNT,
    nonce: 2n,
    deadline: now() + 1800n,
  });
  const sign = (v = values()) => {
    const { domain, types, message } = buildEip2612TypedData(DOMAIN, v);
    return owner.signTypedData(domain, types, message);
  };

  it('finds the domain that matches the token DOMAIN_SEPARATOR', async () => {
    await expect(
      readEip2612Domain(fakeProvider({ permit: true }), TOKEN, chainId),
    ).resolves.toEqual(DOMAIN);
  });

  it.each([
    ['tokens without permit', { permit: false }],
    ['a DAI-like permit typehash', { permit: true, typehash: id('other') }],
    ['an unmatched domain separator', { permit: true, separator: id('x') }],
  ])('rejects %s', async (_n, state) => {
    await expect(
      readEip2612Domain(fakeProvider(state), TOKEN, chainId),
    ).resolves.toBeNull();
  });

  it('encodes the 224-byte IERC20Permit.permit arguments', async () => {
    const v = values();
    const signature = await sign(v);
    const permit = encodeEip2612Permit(v, signature);
    expect((permit.length - 2) / 2).toBe(224);
    const [o, spender, value, deadline, vv] = AbiCoder.defaultAbiCoder().decode(
      [
        'address',
        'address',
        'uint256',
        'uint256',
        'uint8',
        'bytes32',
        'bytes32',
      ],
      permit,
    );
    expect([o, spender, value, deadline]).toEqual([
      owner.address,
      EIP2612_SPENDER,
      v.value,
      v.deadline,
    ]);
    expect([27n, 28n]).toContain(vv);
  });

  it('accepts the owner signature and rejects changed values', async () => {
    const v = values();
    const signature = await sign(v);
    expect(() => verifyEip2612Signature(DOMAIN, v, signature)).not.toThrow();
    expect(() =>
      verifyEip2612Signature(DOMAIN, { ...v, value: v.value + 1n }, signature),
    ).toThrow(BadRequestException);
  });
});

describe('InchService Fusion EIP-2612', () => {
  const originalEnv = process.env;
  const owner = Wallet.createRandom();
  let provider: ReturnType<typeof fakeProvider>;
  let service: InchService;

  const build = (state: TokenState) => {
    provider = fakeProvider(state);
    service = new InchService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { getProviderForChainId: jest.fn(() => provider) } as any,
    );
  };

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      QUOTER_BASE: 'https://api.1inch.dev/swap/v6.0',
      FUSION_PLUS_QUOTER_BASE: 'https://api.1inch.dev/fusion-plus/quoter',
      INCH_RELAYER_BASE: 'https://api.1inch.dev/fusion/relayer',
      FUSION_PLUS_RELAYER_BASE: 'https://api.1inch.dev/fusion-plus/relayer',
      INCH_ORDER_BASE: 'https://api.1inch.dev/fusion/orders',
      FUSION_PLUS_ORDER_BASE: 'https://api.1inch.dev/fusion-plus/orders/',
    };
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    build({ permit: true, nonce: 4n });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    process.env = originalEnv;
  });

  const prepare = () =>
    service.prepareFusionPermit2({
      chain: 'POL',
      tokenIn: TOKEN,
      amount: AMOUNT.toString(),
      walletAddress: owner.address,
    } as any);

  describe('prepareFusionPermit2', () => {
    it('returns an exact-amount Permit for the 1inch LOP', async () => {
      const result: any = await prepare();
      expect(result.mode).toBe('eip2612');
      expect(result.typedData.domain).toEqual(DOMAIN);
      expect(result.typedData.primaryType).toBe('Permit');
      expect(result.typedData.message).toMatchObject({
        owner: owner.address,
        spender: EIP2612_SPENDER,
        value: AMOUNT.toString(),
        nonce: '4',
      });
    });

    it('keeps the router flow when the router allowance already covers it', async () => {
      build({ permit: true, toRouter: AMOUNT });
      await expect(prepare()).resolves.toEqual({ mode: 'router' });
    });
  });

  describe('buildFusionOrder', () => {
    const signed = async (patch: Partial<Record<string, bigint>> = {}) => {
      const v = {
        owner: owner.address,
        value: AMOUNT,
        nonce: 4n,
        deadline: now() + 1800n,
        ...patch,
      };
      const { domain, types, message } = buildEip2612TypedData(DOMAIN, v);
      const signature = await owner.signTypedData(domain, types, message);
      return {
        values: v,
        dto: {
          signature,
          value: v.value.toString(),
          nonce: v.nonce.toString(),
          deadline: v.deadline.toString(),
        },
      };
    };
    const order = (extra: Record<string, unknown> = {}) =>
      ({
        chain: 'POL',
        quote: { quoteId: 'q' },
        tokenIn: TOKEN,
        tokenOut: OUT,
        amount: AMOUNT.toString(),
        walletAddress: owner.address,
        ...extra,
      }) as any;
    const params = (post: jest.SpyInstance) => post.mock.calls[0][2].params;

    it('sends the encoded permit with isPermit2 false', async () => {
      const post = jest
        .spyOn(service as any, 'providerPost')
        .mockResolvedValue({});
      const { values, dto } = await signed();
      await service.buildFusionOrder(order({ eip2612: dto }));
      expect(params(post)).toMatchObject({
        isPermit2: false,
        permit: encodeEip2612Permit(values, dto.signature),
      });
    });

    it.each([
      [
        'another signer',
        async () =>
          order({
            eip2612: (await signed()).dto,
            walletAddress: Wallet.createRandom().address,
          }),
      ],
      [
        'a stale nonce',
        async () => order({ eip2612: (await signed({ nonce: 3n })).dto }),
      ],
      [
        'an amount other than the order',
        async () =>
          order({ eip2612: (await signed({ value: AMOUNT + 1n })).dto }),
      ],
      [
        'an expired deadline',
        async () =>
          order({ eip2612: (await signed({ deadline: now() - 1n })).dto }),
      ],
      [
        'a deadline too far ahead',
        async () =>
          order({ eip2612: (await signed({ deadline: now() + 7200n })).dto }),
      ],
      [
        'Permit2 and a permit together',
        async () => order({ usePermit2: true, eip2612: (await signed()).dto }),
      ],
    ])('rejects %s before calling 1inch', async (_name, make) => {
      const post = jest.spyOn(service as any, 'providerPost');
      await expect(
        service.buildFusionOrder(await make()),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(post).not.toHaveBeenCalled();
    });
  });
});

import { BadRequestException, Logger } from '@nestjs/common';
import { AbiCoder, Interface, Wallet, getAddress } from 'ethers';
import { ChainId } from '../../common/enums/chain.enum';
import { ETH_ERC20_ABI } from '../../common/abi/eth';
import { InchService } from './1inch.service';
import {
  ERC20_APPROVE_ABI,
  NATIVE_TOKEN_ADDRESS,
  PERMIT2_ABI,
  PERMIT2_ADDRESS,
  PERMIT2_SPENDER,
  buildPermitSingleTypedData,
  encodePermit2Permit,
  verifyPermit2Signature,
} from './permit2';

const TOKEN = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const OUT = '0x3333333333333333333333333333333333333333';
const AMOUNT = 5_000_000n;
const chainId = Number(ChainId['ARB']);
const erc20 = new Interface(ETH_ERC20_ABI);
const permit2Iface = new Interface(PERMIT2_ABI);
const now = () => BigInt(Math.floor(Date.now() / 1000));

interface ChainState {
  code?: string;
  toRouter?: bigint;
  toPermit2?: bigint;
  permit2?: [bigint, bigint, bigint];
}

function fakeProvider(state: ChainState) {
  return {
    getCode: jest.fn().mockResolvedValue(state.code ?? '0x6080'),
    call: jest.fn(async (tx: { to: string; data: string }) => {
      if (getAddress(tx.to) === PERMIT2_ADDRESS) {
        return permit2Iface.encodeFunctionResult(
          'allowance',
          state.permit2 ?? [0n, 0n, 0n],
        );
      }
      const [, spender] = erc20.decodeFunctionData('allowance', tx.data);
      const value =
        getAddress(spender) === PERMIT2_ADDRESS
          ? (state.toPermit2 ?? 0n)
          : (state.toRouter ?? 0n);
      return erc20.encodeFunctionResult('allowance', [value]);
    }),
  };
}

describe('Permit2 helpers', () => {
  const owner = Wallet.createRandom();
  const values = () => ({
    token: TOKEN,
    amount: AMOUNT,
    expiration: now() + 1800n,
    nonce: 3n,
    sigDeadline: now() + 1800n,
  });
  const sign = async (v = values()) => {
    const { domain, types, message } = buildPermitSingleTypedData(chainId, v);
    return owner.signTypedData(domain, types, message);
  };

  it('encodes the 352-byte IPermit2.permit arguments with a 64-byte signature', async () => {
    const v = values();
    const signature = await sign(v);
    const permit = encodePermit2Permit(owner.address, v, signature);
    expect((permit.length - 2) / 2).toBe(352);
    const [decodedOwner, single, sig] = AbiCoder.defaultAbiCoder().decode(
      [
        'address',
        'tuple(tuple(address,uint160,uint48,uint48),address,uint256)',
        'bytes',
      ],
      permit,
    );
    expect(decodedOwner).toBe(owner.address);
    expect(single[0]).toEqual([TOKEN, v.amount, v.expiration, v.nonce]);
    expect(single[1]).toBe(PERMIT2_SPENDER);
    expect(single[2]).toBe(v.sigDeadline);
    expect((sig.length - 2) / 2).toBe(64);
  });

  it('accepts the owner signature and rejects other signers or changed values', async () => {
    const v = values();
    const signature = await sign(v);
    expect(() =>
      verifyPermit2Signature(chainId, owner.address, v, signature),
    ).not.toThrow();
    expect(() =>
      verifyPermit2Signature(
        chainId,
        Wallet.createRandom().address,
        v,
        signature,
      ),
    ).toThrow(BadRequestException);
    expect(() =>
      verifyPermit2Signature(
        chainId,
        owner.address,
        { ...v, amount: v.amount + 1n },
        signature,
      ),
    ).toThrow(BadRequestException);
  });
});

describe('InchService Fusion Permit2', () => {
  const originalEnv = process.env;
  const owner = Wallet.createRandom();
  let provider: ReturnType<typeof fakeProvider>;
  let service: InchService;

  const build = (state: ChainState) => {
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
  const prepare = (tokenIn = TOKEN) =>
    service.prepareFusionPermit2({
      chain: 'ARB',
      tokenIn,
      amount: AMOUNT.toString(),
      walletAddress: owner.address,
    } as any);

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
    build({});
  });
  afterEach(() => {
    jest.restoreAllMocks();
    process.env = originalEnv;
  });

  describe('prepareFusionPermit2', () => {
    it('returns native for the native token without chain reads', async () => {
      await expect(prepare(NATIVE_TOKEN_ADDRESS)).resolves.toEqual({
        mode: 'native',
      });
      expect(provider.call).not.toHaveBeenCalled();
    });

    it('keeps the router flow when the router allowance already covers it', async () => {
      build({ toRouter: AMOUNT });
      await expect(prepare()).resolves.toEqual({ mode: 'router' });
    });

    it('keeps the router flow on chains without Permit2', async () => {
      build({ code: '0x', toPermit2: AMOUNT });
      await expect(prepare()).resolves.toEqual({ mode: 'router' });
    });

    it('asks for an exact-amount approve of Permit2', async () => {
      const result: any = await prepare();
      expect(result.mode).toBe('approve');
      expect(result.approveTx.to).toBe(TOKEN);
      const [spender, amount] = new Interface(
        ERC20_APPROVE_ABI,
      ).decodeFunctionData(
        'approve',
        result.approveTx.data,
      );
      expect(spender).toBe(PERMIT2_ADDRESS);
      expect(amount).toBe(AMOUNT);
    });

    it('needs no signature while the Permit2 allowance is live', async () => {
      build({
        toPermit2: AMOUNT,
        permit2: [AMOUNT, now() + 3600n, 4n],
      });
      await expect(prepare()).resolves.toEqual({
        mode: 'permit2',
        signatureRequired: false,
      });
    });

    it('returns PermitSingle typed data with the current nonce', async () => {
      build({ toPermit2: AMOUNT, permit2: [0n, 0n, 7n] });
      const result: any = await prepare();
      expect(result).toMatchObject({ mode: 'permit2', signatureRequired: true });
      expect(result.typedData.domain).toEqual({
        name: 'Permit2',
        chainId,
        verifyingContract: PERMIT2_ADDRESS,
      });
      expect(result.typedData.message).toMatchObject({
        details: { token: TOKEN, amount: AMOUNT.toString(), nonce: '7' },
        spender: PERMIT2_SPENDER,
      });
    });
  });

  describe('buildFusionOrder', () => {
    const signed = async (patch: Record<string, bigint> = {}) => {
      const v = {
        token: TOKEN,
        amount: AMOUNT,
        expiration: now() + 1800n,
        nonce: 0n,
        sigDeadline: now() + 1800n,
        ...patch,
      };
      const { domain, types, message } = buildPermitSingleTypedData(
        chainId,
        v,
      );
      return {
        values: v,
        dto: {
          signature: await owner.signTypedData(domain, types, message),
          amount: v.amount.toString(),
          expiration: v.expiration.toString(),
          nonce: v.nonce.toString(),
          sigDeadline: v.sigDeadline.toString(),
        },
      };
    };
    const order = (extra: Record<string, unknown> = {}) =>
      ({
        chain: 'ARB',
        quote: { quoteId: 'q' },
        tokenIn: TOKEN,
        tokenOut: OUT,
        amount: AMOUNT.toString(),
        walletAddress: owner.address,
        ...extra,
      }) as any;
    const params = (post: jest.SpyInstance) => post.mock.calls[0][2].params;

    it('keeps isPermit2 false without usePermit2 (older apps)', async () => {
      const post = jest
        .spyOn(service as any, 'providerPost')
        .mockResolvedValue({});
      await service.buildFusionOrder(order());
      expect(params(post)).toMatchObject({ isPermit2: false });
      expect(params(post).permit).toBeUndefined();
    });

    it('sends isPermit2 and the encoded permit for a valid signature', async () => {
      const post = jest
        .spyOn(service as any, 'providerPost')
        .mockResolvedValue({});
      const { values, dto } = await signed();
      await service.buildFusionOrder(
        order({ usePermit2: true, permit2: dto }),
      );
      expect(params(post)).toMatchObject({
        isPermit2: true,
        permit: encodePermit2Permit(owner.address, values, dto.signature),
      });
    });

    it('sends isPermit2 without a permit when the allowance is already set', async () => {
      const post = jest
        .spyOn(service as any, 'providerPost')
        .mockResolvedValue({});
      await service.buildFusionOrder(order({ usePermit2: true }));
      expect(params(post)).toMatchObject({ isPermit2: true });
      expect(params(post).permit).toBeUndefined();
    });

    it.each([
      ['another signer', async () => {
        const { dto } = await signed();
        return order({
          usePermit2: true,
          permit2: dto,
          walletAddress: Wallet.createRandom().address,
        });
      }],
      ['an expired deadline', async () => {
        const { dto } = await signed({ sigDeadline: now() - 1n });
        return order({ usePermit2: true, permit2: dto });
      }],
      ['an amount below the order', async () => {
        const { dto } = await signed({ amount: AMOUNT - 1n });
        return order({ usePermit2: true, permit2: dto });
      }],
      ['the native token', async () =>
        order({ usePermit2: true, tokenIn: NATIVE_TOKEN_ADDRESS }),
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

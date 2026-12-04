import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { StoreSwapOrderDto } from './updateOrder.dto';

const basePayload = {
  txHash: '0xabc',
  provider: 'EVMTX',
  fromToken: 'USDT',
  toToken: 'USDT',
  amountIn: '1',
  amountOut: '1',
};

function build(payload: Record<string, unknown>) {
  const dto = plainToInstance(StoreSwapOrderDto, {
    ...basePayload,
    ...payload,
  });
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto, errors };
}

describe('StoreSwapOrderDto', () => {
  it.each([
    ['BNB', 'BSC'],
    ['bnb', 'BSC'],
    ['AVA', 'AVAX'],
    ['BAS', 'BASE'],
    ['OP', 'OPT'],
    ['STELLAR', 'STR'],
    ['eth', 'ETH'],
    ['SRB', 'SRB'],
  ])('maps chain %s to %s', (input, expected) => {
    const { dto, errors } = build({ fromChain: input, toChain: input });

    expect(errors).toHaveLength(0);
    expect(dto.fromChain).toBe(expected);
    expect(dto.toChain).toBe(expected);
  });

  it('still rejects unknown chains', () => {
    const { errors } = build({ fromChain: 'DOGE', toChain: 'ETH' });

    expect(errors.map((e) => e.property)).toContain('fromChain');
  });

  it('accepts depositAddress from the NEAR Intent flow', () => {
    const { errors } = build({
      provider: 'NEARINTENT',
      fromChain: 'ETH',
      toChain: 'SRB',
      depositAddress: '0x0000000000000000000000000000000000000001',
    });

    expect(errors).toHaveLength(0);
  });

  it('still rejects other unknown fields', () => {
    const { errors } = build({
      fromChain: 'ETH',
      toChain: 'ETH',
      somethingElse: 'x',
    });

    expect(errors.map((e) => e.property)).toContain('somethingElse');
  });
});

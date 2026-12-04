import {
  calculateBridgeQuote,
  calculateBridgeQuoteV2,
  calculateReverseBridgeQuote,
} from './bridge-fee';

describe('Stellar source bridge fees', () => {
  it('keeps a non-zero maxFee for standard EVM router calls', () => {
    expect(calculateBridgeQuote(2_000_000n, 25n, '0', false)).toEqual({
      protocolFee: 5_000n,
      maxFee: 1n,
      minimumReceived: 1_994_999n,
    });
  });

  it('deducts the treasury fee before calculating the CCTP fee', () => {
    expect(calculateReverseBridgeQuote(100_000_000n, 25n, '1.3')).toEqual({
      protocolFee: 250_000n,
      netAmount: 99_750_000n,
      maxFee: 15_561n,
      minimumReceived: 99_734_439n,
    });
  });

  it('rejects an amount consumed by fees', () => {
    expect(() => calculateReverseBridgeQuote(1n, 10_000n, '1')).toThrow();
  });
});

describe('v2 router (EVM to Stellar) fees', () => {
  it('pays Circle maxFee out of the protocol fee', () => {
    // 100 USDC, 30 bps, Circle fast fee 1.3 bps (+20% buffer)
    expect(
      calculateBridgeQuoteV2(100_000_000n, 30n, '1.3', true, 1_000_000n),
    ).toEqual({
      protocolFee: 300_000n,
      maxFee: 15_600n,
      minimumReceived: 99_700_000n,
    });
  });

  it('adds the Circle forwarding fee to maxFee', () => {
    expect(
      calculateBridgeQuoteV2(100_000_000n, 30n, '0', false, 1_000_000n, 200_000n),
    ).toMatchObject({ maxFee: 200_001n, minimumReceived: 99_700_000n });
  });

  it('rejects when Circle fee would exceed the protocol fee (router would revert)', () => {
    expect(() =>
      calculateBridgeQuoteV2(10_000_000n, 30n, '0', false, 1_000_000n, 200_000n),
    ).toThrow(/exceeds the protocol fee/);
  });

  it('rejects amounts below the router minimum', () => {
    expect(() =>
      calculateBridgeQuoteV2(999_999n, 30n, '0', false, 1_000_000n),
    ).toThrow(/Minimum bridge amount is 1.0 USDC/);
  });
});

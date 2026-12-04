import { BadRequestException } from '@nestjs/common';
import { formatUnits, parseUnits } from 'ethers';

export function calculateCircleMaxFee(
  amount: bigint,
  minimumFee: string,
  fast: boolean,
): bigint {
  const scaledRate = parseUnits(minimumFee, 6);
  const denominator = 10_000n * 1_000_000n * 100n;
  let maxFee = (amount * scaledRate * 120n + denominator - 1n) / denominator;
  // The deployed EVM bridge routers require a non-zero maxFee even for
  // standard (finality 2000) transfers where Circle reports zero fee.
  if (maxFee < 1n) maxFee = 1n;
  if (fast && maxFee < 1000n) maxFee = 1000n;
  return maxFee;
}

export function calculateBridgeQuote(
  amount: bigint,
  feeBps: bigint,
  circleMinimumFee: string,
  fast: boolean,
) {
  const protocolFee = (amount * feeBps) / 10_000n;
  const maxFee = calculateCircleMaxFee(amount, circleMinimumFee, fast);
  const minimumReceived = amount - protocolFee - maxFee;
  if (minimumReceived <= 0n) {
    throw new BadRequestException('Amount is too small to cover bridge fees.');
  }
  return { protocolFee, maxFee, minimumReceived };
}

/**
 * v2 router (SwiftExRouterEVM): the router pulls exactly `amount`, keeps
 * `protocolFee - maxFee`, and burns `amount - protocolFee + maxFee`. Circle's fee is paid
 * out of the protocol fee, so the tx reverts unless maxFee <= protocolFee. Whatever Circle
 * does not charge of maxFee is minted to the recipient, so the recipient gets at least
 * `amount - protocolFee`.
 */
export function calculateBridgeQuoteV2(
  amount: bigint,
  feeBps: bigint,
  circleMinimumFee: string,
  fast: boolean,
  minBridgeAmount: bigint,
  forwardFee?: bigint,
) {
  if (amount < minBridgeAmount) {
    throw new BadRequestException(
      `Minimum bridge amount is ${formatUnits(minBridgeAmount, 6)} USDC.`,
    );
  }
  const protocolFee = (amount * feeBps) / 10_000n;
  // Circle charges on the burned amount, which never exceeds `amount`: an upper bound.
  const maxFee =
    calculateCircleMaxFee(amount, circleMinimumFee, fast) + (forwardFee ?? 0n);
  if (maxFee > protocolFee) {
    throw new BadRequestException(
      'Amount is too small: Circle bridge fee exceeds the protocol fee.',
    );
  }
  const minimumReceived = amount - protocolFee;
  if (minimumReceived <= 0n) {
    throw new BadRequestException('Amount is too small to cover bridge fees.');
  }
  return { protocolFee, maxFee, minimumReceived };
}

export function calculateReverseBridgeQuote(
  amount: bigint,
  feeBps: bigint,
  circleMinimumFee: string,
) {
  const protocolFee = (amount * feeBps) / 10_000n;
  const netAmount = amount - protocolFee;
  const maxFee = calculateCircleMaxFee(netAmount, circleMinimumFee, false);
  const minimumReceived = netAmount - maxFee;
  if (netAmount <= 0n || minimumReceived <= 0n) {
    throw new BadRequestException('Amount is too small to cover bridge fees.');
  }
  return { protocolFee, netAmount, maxFee, minimumReceived };
}

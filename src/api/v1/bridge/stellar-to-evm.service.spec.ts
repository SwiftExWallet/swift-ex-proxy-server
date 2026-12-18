import { BadRequestException, ConflictException } from '@nestjs/common';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { StellarToEvmService } from './stellar-to-evm.service';
import { BridgeDirection } from './types/bridge-direction.type';
import { BridgeStatus } from './types/bridge-status.type';
import { CCTP_FORWARD_HOOK } from './circle/cctp-message';

const stellarAddress = Keypair.fromRawEd25519Seed(
  Buffer.alloc(32, 7),
).publicKey();
const tokenMessenger = StrKey.encodeContract(Buffer.alloc(32, 2));
const messageTransmitter = StrKey.encodeContract(Buffer.alloc(32, 3));
const usdc = StrKey.encodeContract(Buffer.alloc(32, 4));
const evmAddress = '0x4444444444444444444444444444444444444444';
const evmMessenger = '0x2222222222222222222222222222222222222222';

function message(expected: any): string {
  const bytes = Buffer.alloc(376);
  bytes.writeUInt32BE(1, 0);
  bytes.writeUInt32BE(27, 4);
  bytes.writeUInt32BE(expected.destinationDomain, 8);
  bytes.fill(9, 12, 44);
  for (const [field, offset] of [
    ['sender', 44],
    ['recipient', 76],
    ['burnToken', 152],
    ['mintRecipient', 184],
    ['messageSender', 248],
  ] as const)
    Buffer.from(expected[field].slice(2), 'hex').copy(bytes, offset);
  bytes.writeUInt32BE(2000, 140);
  bytes.writeUInt32BE(2000, 144);
  bytes.writeUInt32BE(1, 148);
  bytes.writeBigUInt64BE(expected.amount, 240);
  bytes.writeBigUInt64BE(expected.maxFee, 304);
  return `0x${bytes.toString('hex')}`;
}

describe('StellarToEvmService recovery', () => {
  let current: any;
  let repository: any;
  let stellar: any;
  let evm: any;
  let circle: any;
  let service: StellarToEvmService;

  beforeEach(() => {
    current = {
      id: 'transfer',
      direction: BridgeDirection.STELLAR_TO_EVM,
      evmAddress,
      stellarAddress,
      amount: '1.5',
      amountRaw: '1500000',
      netAmountRaw: '1492500',
      protocolFeeRaw: '7500',
      feeBps: '50',
      maxFee: '100',
      minimumReceived: '1.4924',
      fast: false,
      sourceDomain: 27,
      destinationDomain: 0,
      sourceTokenMessenger: tokenMessenger,
      destinationTokenMessenger: evmMessenger,
      sourceMessageTransmitter: messageTransmitter,
      destinationMessageTransmitter:
        '0x3333333333333333333333333333333333333333',
      sourceUsdcAddress: usdc,
      destinationUsdcAddress: '0x1111111111111111111111111111111111111111',
      status: BridgeStatus.ATTESTATION_PENDING,
      sourceTxHash: 'ab'.repeat(32),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    repository = {
      get: jest.fn(() => Promise.resolve(structuredClone(current))),
      acquireLease: jest.fn((_id, owner) =>
        Promise.resolve({
          ...structuredClone(current),
          leaseOwner: owner,
        }),
      ),
      releaseLease: jest.fn().mockResolvedValue(undefined),
      updateLeased: jest.fn((_id, _owner, patch) => {
        current = { ...current, ...patch };
        return Promise.resolve(structuredClone(current));
      }),
      findByIdempotencyKey: jest.fn().mockResolvedValue(null),
      findRecoverable: jest.fn().mockResolvedValue([]),
      findStaleUnsigned: jest.fn().mockResolvedValue([]),
    };
    stellar = {
      getTransaction: jest.fn(),
      broadcast: jest.fn(),
      verifyBurnEvents: jest.fn(),
      verifySignedXdr: jest.fn(),
    };
    evm = {
      prepareMint: jest.fn(),
      isMessageReceived: jest.fn().mockResolvedValue(false),
      receipt: jest.fn(),
      broadcast: jest.fn(),
      verifyMint: jest.fn(),
    };
    circle = { getStellarAttestation: jest.fn() };
    service = new StellarToEvmService(repository, stellar, evm, circle);
  });

  it('resumes a confirmed burn after restart without constructing another burn', async () => {
    current.status = BridgeStatus.SOURCE_PENDING;
    current.signedStellarXdr = 'signed-burn';
    stellar.getTransaction.mockResolvedValue({ status: 'SUCCESS' });
    stellar.verifyBurnEvents.mockReturnValue({ message: '0xsource-message' });
    await expect(service.status('transfer')).resolves.toMatchObject({
      status: BridgeStatus.ATTESTATION_PENDING,
      message: '0xsource-message',
    });
    expect(stellar.broadcast).not.toHaveBeenCalled();
    expect(current.signedStellarXdr).toBeNull();
  });

  it('keeps attestation timeout pending for a later retry', async () => {
    circle.getStellarAttestation.mockResolvedValue(null);
    await expect(service.status('transfer')).resolves.toMatchObject({
      status: BridgeStatus.ATTESTATION_PENDING,
    });
    expect(evm.prepareMint).not.toHaveBeenCalled();
  });

  it('completes without a new mint when the CCTP nonce is already consumed', async () => {
    const expected = (service as any).expectedBurn(current);
    circle.getStellarAttestation.mockResolvedValue({
      message: message(expected),
      attestation: '0xattestation',
    });
    evm.prepareMint.mockResolvedValue(null);
    await expect(service.status('transfer')).resolves.toMatchObject({
      status: BridgeStatus.COMPLETED,
    });
    expect(current.activeStellarKey).toBeNull();
  });

  it('persists the attestation checkpoint when mint simulation fails', async () => {
    const expected = (service as any).expectedBurn(current);
    circle.getStellarAttestation.mockResolvedValue({
      message: message(expected),
      attestation: '0xattestation',
    });
    evm.prepareMint.mockRejectedValue(new Error('simulation reverted'));
    await expect(service.status('transfer')).rejects.toThrow(
      'simulation reverted',
    );
    expect(current).toMatchObject({
      status: BridgeStatus.ATTESTATION_PENDING,
      attestation: '0xattestation',
    });
  });

  it('completes destination recovery after the nonce is consumed', async () => {
    current.status = BridgeStatus.DESTINATION_PENDING;
    current.messageNonce = '0x' + '09'.repeat(32);
    current.destinationTxHash = '0xmint';
    evm.isMessageReceived.mockResolvedValue(true);
    await expect(service.status('transfer')).resolves.toMatchObject({
      status: BridgeStatus.COMPLETED,
      destinationTxHash: '0xmint',
    });
    expect(evm.broadcast).not.toHaveBeenCalled();
  });

  it('persists the burn hash and signed bytes before broadcasting', async () => {
    current.status = BridgeStatus.BURN_SIGNATURE_REQUIRED;
    current.stellarUnsignedXdr = 'unsigned-burn';
    stellar.verifySignedXdr.mockReturnValue({
      hash: () => Buffer.alloc(32, 8),
    });
    stellar.broadcast.mockImplementation(() => {
      expect(current.status).toBe(BridgeStatus.SOURCE_PENDING);
      expect(current.sourceTxHash).toBe('08'.repeat(32));
      expect(current.signedStellarXdr).toBe('signed-burn');
      return Promise.resolve({ status: 'PENDING' });
    });
    await expect(
      service.submitStellarSignature('transfer', 'signed-burn'),
    ).resolves.toMatchObject({
      status: BridgeStatus.SOURCE_PENDING,
      sourceTxHash: '08'.repeat(32),
    });
  });

  it('does not advance when another worker owns the lease', async () => {
    repository.acquireLease.mockResolvedValue(null);
    circle.getStellarAttestation.mockResolvedValue(null);
    await service.status('transfer');
    expect(circle.getStellarAttestation).not.toHaveBeenCalled();
  });

  it('reuses a matching wallet-scoped idempotency key and returns its signing request', async () => {
    current.status = BridgeStatus.BURN_SIGNATURE_REQUIRED;
    current.idempotencyKey = 'request-123';
    current.stellarUnsignedXdr = 'unsigned-burn';
    repository.findByIdempotencyKey.mockResolvedValue(current);

    await expect(
      service.create({
        direction: BridgeDirection.STELLAR_TO_EVM,
        idempotencyKey: 'request-123',
        stellarAddress,
        evmAddress,
        amount: '1.5',
        fast: false,
      }),
    ).resolves.toMatchObject({
      status: BridgeStatus.BURN_SIGNATURE_REQUIRED,
      signingRequest: { type: 'STELLAR', purpose: 'BURN' },
    });
    expect(repository.findByIdempotencyKey).toHaveBeenCalledWith(
      'request-123',
      stellarAddress,
    );
  });

  it('rejects reuse of an idempotency key with a different request', async () => {
    current.idempotencyKey = 'request-123';
    repository.findByIdempotencyKey.mockResolvedValue(current);

    await expect(
      service.create({
        direction: BridgeDirection.STELLAR_TO_EVM,
        idempotencyKey: 'request-123',
        stellarAddress,
        evmAddress,
        amount: '2',
        fast: false,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('StellarToEvmService forwarded (mainnet router) flow', () => {
  const PUBLIC = 'Public Global Stellar Network ; September 2015';
  const router = StrKey.encodeContract(Buffer.alloc(32, 5));
  const env = {
    ARBITRUM_ROUTER_ADDRESS: '0xa96dbed64b4743f90781bfcd14dbb8f58f06ad20',
    ARBITRUM_USDC_ADDRESS: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    ARBITRUM_TOKEN_MESSENGER_V2_ADDRESS:
      '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
    ARBITRUM_MESSAGE_TRANSMITTER_V2_ADDRESS:
      '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64',
  };
  let current: any;
  let repository: any;
  let stellar: any;
  let evm: any;
  let circle: any;
  let service: StellarToEvmService;

  function forwardedMessage(expected: any): string {
    const b = Buffer.from(message(expected).slice(2), 'hex');
    b.writeUInt32BE(1000, 140);
    return '0x' + b.toString('hex') + CCTP_FORWARD_HOOK.slice(2);
  }

  beforeEach(() => {
    Object.assign(process.env, env);
    current = null;
    repository = {
      get: jest.fn(() => Promise.resolve(structuredClone(current))),
      create: jest.fn((data) => {
        current = { id: 'fwd', createdAt: new Date(), updatedAt: new Date(), ...data };
        return Promise.resolve(structuredClone(current));
      }),
      acquireLease: jest.fn((_id, owner) =>
        Promise.resolve({ ...structuredClone(current), leaseOwner: owner }),
      ),
      releaseLease: jest.fn().mockResolvedValue(undefined),
      updateLeased: jest.fn((_id, _owner, patch) => {
        current = { ...current, ...patch };
        return Promise.resolve(structuredClone(current));
      }),
      findByIdempotencyKey: jest.fn().mockResolvedValue(null),
    };
    stellar = {
      network: PUBLIC,
      validateAddress: jest.fn(),
      balanceRaw: jest.fn().mockResolvedValue(1_000_000_000n), // 100 USDC (7 dp)
      routerQuote: jest.fn().mockResolvedValue({
        fee: 300_000n, // 0.03 USDC of 10 USDC at 30 bps (7 dp)
        net: 99_700_000n,
        feeBps: 30,
        minAmount: 10_000_000n,
      }),
      buildRouterForwardedBurnTransaction: jest.fn().mockResolvedValue('burn-xdr'),
      buildApprovalTransaction: jest.fn(),
      swiftExRouterAddress: router,
      tokenMessengerAddress: tokenMessenger,
      messageTransmitterAddress: messageTransmitter,
      usdcContractAddress: usdc,
      getTransaction: jest.fn(),
      verifyBurnEvents: jest.fn(),
    };
    evm = {
      isMessageReceived: jest.fn().mockResolvedValue(false),
      prepareMint: jest.fn(),
    };
    circle = {
      getStellarForwardFee: jest.fn().mockResolvedValue(66_514n),
      getStellarAttestation: jest.fn(),
    };
    service = new StellarToEvmService(repository, stellar, evm, circle);
  });
  afterEach(() => {
    for (const key of Object.keys(env)) delete process.env[key];
  });

  const request = (amount = '10') => ({
    direction: BridgeDirection.STELLAR_TO_EVM,
    evmAddress,
    stellarAddress,
    amount,
    fast: false,
    idempotencyKey: 'mobile-key-1234',
  });

  it('quotes from the router split and Circle forwarding fee, defaulting to Arbitrum', async () => {
    await expect(service.quote(request() as any)).resolves.toMatchObject({
      destinationChain: 'arbitrum',
      destinationChainId: 42161,
      forwarded: true,
      feeBps: '30',
      protocolFeeRaw: '30000',
      netAmountRaw: '9970000',
      maxFeeRaw: '0',
      forwardFeeRaw: '66514',
      minimumReceivedRaw: '9903486',
    });
    expect(stellar.routerQuote).toHaveBeenCalledWith(stellarAddress, 100_000_000n);
    expect(circle.getStellarForwardFee).toHaveBeenCalledWith(3);
  });

  it('rejects amounts below the router minimum or eaten by the forwarding fee', async () => {
    await expect(service.quote(request('0.5') as any)).rejects.toThrow(
      /Minimum bridge amount is 1.0 USDC/,
    );
    circle.getStellarForwardFee.mockResolvedValue(9_970_000n);
    await expect(service.quote(request() as any)).rejects.toThrow(
      /forwarding fee/,
    );
  });

  it('refuses a testnet destination on a mainnet-configured instance', async () => {
    await expect(
      service.quote({ ...request(), destinationChain: 'sepolia' } as any),
    ).rejects.toThrow(/testnet chain; this bridge is configured for Stellar mainnet/);
  });

  it('creates a single-signature router burn (no approval) with the forwarded route snapshot', async () => {
    const transfer = await service.create(request() as any);
    expect(stellar.buildApprovalTransaction).not.toHaveBeenCalled();
    expect(stellar.buildRouterForwardedBurnTransaction).toHaveBeenCalledWith(
      stellarAddress,
      evmAddress,
      100_000_000n,
      3,
      30,
      665_140n,
    );
    expect(transfer).toMatchObject({
      status: BridgeStatus.BURN_SIGNATURE_REQUIRED,
      signingRequest: { type: 'STELLAR', purpose: 'BURN', xdr: 'burn-xdr' },
      forwarded: true,
      destinationChain: 'arbitrum',
      destinationDomain: 3,
      stellarRouterAddress: router,
      destinationTokenMessenger: env.ARBITRUM_TOKEN_MESSENGER_V2_ADDRESS,
      destinationMessageTransmitter: env.ARBITRUM_MESSAGE_TRANSMITTER_V2_ADDRESS,
    });
  });

  it('expects the router as depositor/message sender with the forward hook', async () => {
    await service.create(request() as any);
    const expected = (service as any).expectedBurn(current);
    expect(expected).toMatchObject({
      destinationDomain: 3,
      amount: 9_970_000n,
      maxFee: 66_514n,
      minFinality: 1000,
      hookData: CCTP_FORWARD_HOOK,
      depositor: router,
      messageSender: '0x' + '05'.repeat(32),
    });
  });

  it('after attestation waits for Circle, then completes once the nonce is used on Arbitrum', async () => {
    await service.create(request() as any);
    current.status = BridgeStatus.ATTESTATION_PENDING;
    current.sourceTxHash = 'ab'.repeat(32);
    const expected = (service as any).expectedBurn(current);
    const attested = {
      message: forwardedMessage(expected),
      attestation: '0x' + '11'.repeat(65),
      forwardState: 'PENDING',
    };
    circle.getStellarAttestation.mockResolvedValue(attested);
    await expect(service.status('fwd')).resolves.toMatchObject({
      status: BridgeStatus.DESTINATION_PENDING,
      forwardState: 'PENDING',
    });
    expect(evm.prepareMint).not.toHaveBeenCalled();
    expect(evm.isMessageReceived).toHaveBeenCalledWith(expect.any(String), 'arbitrum');

    const mintHash = '0x' + 'cd'.repeat(32);
    circle.getStellarAttestation.mockResolvedValue({
      ...attested,
      forwardState: 'COMPLETE',
      forwardTxHash: mintHash,
    });
    evm.isMessageReceived.mockResolvedValue(true);
    await expect(service.status('fwd')).resolves.toMatchObject({
      status: BridgeStatus.COMPLETED,
      destinationTxHash: mintHash,
    });
  });

  it('falls back to a user-signed Arbitrum mint when Circle forwarding fails', async () => {
    await service.create(request() as any);
    const expected = (service as any).expectedBurn(current);
    Object.assign(current, {
      status: BridgeStatus.DESTINATION_PENDING,
      sourceTxHash: 'ab'.repeat(32),
      message: forwardedMessage(expected),
      attestation: '0x' + '11'.repeat(65),
      messageNonce: '0x' + '09'.repeat(32),
    });
    circle.getStellarAttestation.mockResolvedValue({
      message: current.message,
      attestation: current.attestation,
      forwardState: 'FAILED',
    });
    evm.prepareMint.mockResolvedValue({ chainId: '0xa4b1', to: '0x', data: '0x' });
    await expect(service.status('fwd')).resolves.toMatchObject({
      status: BridgeStatus.MINT_SIGNATURE_REQUIRED,
      signingRequest: { type: 'EVM', purpose: 'MINT' },
    });
    expect(evm.prepareMint).toHaveBeenCalledWith(
      evmAddress,
      current.message,
      current.attestation,
      current.messageNonce,
      'arbitrum',
    );
  });
});

describe('StellarToEvmService abandoned unsigned transfers', () => {
  const PUBLIC = 'Public Global Stellar Network ; September 2015';
  const router = StrKey.encodeContract(Buffer.alloc(32, 5));
  const env = {
    ARBITRUM_ROUTER_ADDRESS: '0xa96dbed64b4743f90781bfcd14dbb8f58f06ad20',
    ARBITRUM_USDC_ADDRESS: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    ARBITRUM_TOKEN_MESSENGER_V2_ADDRESS:
      '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
    ARBITRUM_MESSAGE_TRANSMITTER_V2_ADDRESS:
      '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64',
  };
  const burnHash = 'cd'.repeat(32);
  let docs: Record<string, any>;
  let repository: any;
  let stellar: any;
  let service: StellarToEvmService;

  const blocking = (patch: Record<string, unknown> = {}) => {
    docs.old = {
      id: 'old',
      direction: BridgeDirection.STELLAR_TO_EVM,
      evmAddress,
      stellarAddress,
      amount: '10',
      amountRaw: '10000000',
      status: BridgeStatus.BURN_SIGNATURE_REQUIRED,
      stellarUnsignedXdr: 'old-burn-xdr',
      sourceTxHash: null,
      activeStellarKey: stellarAddress,
      ...patch,
    };
  };

  const request = (key = 'mobile-key-new') => ({
    direction: BridgeDirection.STELLAR_TO_EVM,
    evmAddress,
    stellarAddress,
    amount: '10',
    fast: false,
    idempotencyKey: key,
  });

  beforeEach(() => {
    Object.assign(process.env, env);
    docs = {};
    const lockHolder = () =>
      Object.values(docs).find((d) => d.activeStellarKey === stellarAddress);
    repository = {
      get: jest.fn((id) => Promise.resolve(structuredClone(docs[id]))),
      findById: jest.fn((id) => Promise.resolve(structuredClone(docs[id]))),
      create: jest.fn((data) => {
        if (lockHolder())
          return Promise.reject(Object.assign(new Error('dup'), { code: 11000 }));
        docs.new = { id: 'new', ...data };
        return Promise.resolve(structuredClone(docs.new));
      }),
      acquireLease: jest.fn((id, owner) =>
        Promise.resolve({ ...structuredClone(docs[id]), leaseOwner: owner }),
      ),
      releaseLease: jest.fn().mockResolvedValue(undefined),
      updateLeased: jest.fn((id, _owner, patch) => {
        docs[id] = { ...docs[id], ...patch };
        return Promise.resolve(structuredClone(docs[id]));
      }),
      update: jest.fn((id, patch) => {
        docs[id] = { ...docs[id], ...patch };
        return Promise.resolve(structuredClone(docs[id]));
      }),
      findByIdempotencyKey: jest.fn().mockResolvedValue(null),
      findByActiveStellarKey: jest.fn(() =>
        Promise.resolve(structuredClone(lockHolder() ?? null)),
      ),
      findRecoverable: jest.fn().mockResolvedValue([]),
      findStaleUnsigned: jest.fn(() =>
        Promise.resolve(Object.values(docs).filter((d) => d.activeStellarKey)),
      ),
    };
    stellar = {
      network: PUBLIC,
      validateAddress: jest.fn(),
      balanceRaw: jest.fn().mockResolvedValue(1_000_000_000n),
      routerQuote: jest.fn().mockResolvedValue({
        fee: 300_000n,
        net: 99_700_000n,
        feeBps: 30,
        minAmount: 10_000_000n,
      }),
      buildRouterForwardedBurnTransaction: jest.fn().mockResolvedValue('burn-xdr'),
      swiftExRouterAddress: router,
      tokenMessengerAddress: tokenMessenger,
      messageTransmitterAddress: messageTransmitter,
      usdcContractAddress: usdc,
      isExpired: jest.fn().mockReturnValue(true),
      transactionHash: jest.fn().mockReturnValue(burnHash),
      getTransaction: jest.fn().mockResolvedValue({ status: 'NOT_FOUND' }),
      verifyBurnEvents: jest.fn().mockReturnValue({ message: '0xmsg' }),
    };
    const circle = {
      getStellarForwardFee: jest.fn().mockResolvedValue(66_514n),
      getStellarAttestation: jest.fn(),
    };
    service = new StellarToEvmService(
      repository,
      stellar,
      { isMessageReceived: jest.fn() } as any,
      circle as any,
    );
  });
  afterEach(() => {
    for (const key of Object.keys(env)) delete process.env[key];
  });

  it('fails an expired unsigned transfer that blocks the wallet and creates the new one', async () => {
    blocking();
    await expect(service.create(request() as any)).resolves.toMatchObject({
      id: 'new',
      status: BridgeStatus.BURN_SIGNATURE_REQUIRED,
    });
    expect(docs.old).toMatchObject({
      status: BridgeStatus.FAILED,
      activeStellarKey: null,
    });
    expect(docs.old.notifiedAt).toBeInstanceOf(Date);
  });

  it('keeps the 409 with the blocking transfer id while its XDR is still signable', async () => {
    blocking();
    stellar.isExpired.mockReturnValue(false);
    await expect(service.create(request() as any)).rejects.toMatchObject({
      status: 409,
      response: { transferId: 'old', transferStatus: 'BURN_SIGNATURE_REQUIRED' },
    });
    expect(docs.old.activeStellarKey).toBe(stellarAddress);
  });

  it('never releases a transfer whose burn is already submitted', async () => {
    blocking({ status: BridgeStatus.SOURCE_PENDING, sourceTxHash: burnHash });
    await expect(service.create(request() as any)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(docs.old.status).toBe(BridgeStatus.SOURCE_PENDING);
    expect(stellar.getTransaction).not.toHaveBeenCalled();
  });

  it('resumes instead of failing when the expired burn landed on-chain', async () => {
    blocking();
    stellar.getTransaction.mockResolvedValue({ status: 'SUCCESS' });
    await expect(service.create(request() as any)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(docs.old).toMatchObject({
      status: BridgeStatus.SOURCE_PENDING,
      sourceTxHash: burnHash,
      activeStellarKey: stellarAddress,
    });
  });

  it('cancels an unexpired unsigned transfer on request', async () => {
    blocking({ status: BridgeStatus.APPROVAL_SIGNATURE_REQUIRED });
    stellar.isExpired.mockReturnValue(false);
    await expect(service.cancel('old')).resolves.toMatchObject({
      status: BridgeStatus.FAILED,
      error: 'Cancelled before signing.',
    });
    expect(docs.old.activeStellarKey).toBeNull();
    expect(stellar.getTransaction).not.toHaveBeenCalled();
  });

  it('refuses to cancel once the burn is in flight', async () => {
    blocking({ status: BridgeStatus.ATTESTATION_PENDING, sourceTxHash: burnHash });
    await expect(service.cancel('old')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(docs.old.activeStellarKey).toBe(stellarAddress);
  });

  it('expires stale unsigned transfers from the status poll and the recovery cron', async () => {
    blocking();
    await expect(service.status('old')).resolves.toMatchObject({
      status: BridgeStatus.FAILED,
    });
    blocking({ id: 'old' });
    await service.recover();
    expect(docs.old).toMatchObject({
      status: BridgeStatus.FAILED,
      activeStellarKey: null,
    });
  });

  it('lets a cancelled transfer resume when exactly its burn envelope shows up', async () => {
    blocking();
    await service.cancel('old');
    stellar.getTransaction.mockResolvedValue({ status: 'SUCCESS' });
    jest.spyOn(service as any, 'expectedBurn').mockReturnValue({});
    await expect(service.submitSourceTx('old', 'ee'.repeat(32))).rejects.toThrow(
      /cannot resume/,
    );
    await expect(service.submitSourceTx('old', burnHash)).resolves.toMatchObject({
      status: BridgeStatus.ATTESTATION_PENDING,
      sourceTxHash: burnHash,
    });
    expect(docs.old.notifiedAt).toBeNull();
  });
});

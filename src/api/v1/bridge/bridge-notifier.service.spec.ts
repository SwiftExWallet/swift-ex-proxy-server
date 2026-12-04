import { BridgeNotifierService } from './bridge-notifier.service';
import { BridgeStatus } from './types/bridge-status.type';
import { BridgeDirection } from './types/bridge-direction.type';

describe('BridgeNotifierService', () => {
  const base = {
    id: 't1',
    direction: BridgeDirection.STELLAR_TO_EVM,
    destinationChain: 'arbitrum',
    evmAddress: '0x' + '44'.repeat(20),
    stellarAddress: 'G' + 'A'.repeat(55),
    amount: '1',
    minimumReceived: '0.930758',
    status: BridgeStatus.COMPLETED,
    sourceTxHash: 'abc',
    destinationTxHash: '0xdef',
    deviceId: 'device-1',
    deviceFcmToken: 'fcm-token',
  };

  function setup(claimed: any) {
    let listener: (t: any) => void = () => undefined;
    const repository = {
      onFinalStatus: jest.fn((l) => (listener = l)),
      claimFinalNotification: jest.fn().mockResolvedValue(claimed),
    };
    const notifications = { sendNotification: jest.fn().mockResolvedValue('id') };
    const portfolio = { refreshPortfolio: jest.fn().mockResolvedValue(undefined) };
    const service = new BridgeNotifierService(
      repository as any,
      notifications as any,
      portfolio as any,
    );
    service.onModuleInit();
    return { service, repository, notifications, portfolio, fire: (t: any) => listener(t) };
  }

  it('notifies and refreshes the Arbitrum portfolio on completion', async () => {
    const { service, notifications, portfolio } = setup(base);
    await service.handleFinal('t1');
    expect(notifications.sendNotification).toHaveBeenCalledWith('fcm-token', {
      title: 'Bridge Completed: 0.930758 USDC',
      body: 'Stellar → Arbitrum',
      data: expect.objectContaining({
        type: 'bridge',
        bridgeId: 't1',
        network: 'ARB',
        txHash: '0xdef',
      }),
    });
    expect(portfolio.refreshPortfolio).toHaveBeenCalledWith(
      'device-1',
      base.evmAddress,
      ['ARB'],
    );
  });

  it('does nothing when the notification was already claimed', async () => {
    const { service, notifications, portfolio } = setup(null);
    await service.handleFinal('t1');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
    expect(portfolio.refreshPortfolio).not.toHaveBeenCalled();
  });

  it('notifies failures without refreshing, and skips testnet portfolio', async () => {
    const failed = setup({ ...base, status: BridgeStatus.FAILED });
    await failed.service.handleFinal('t1');
    expect(failed.notifications.sendNotification).toHaveBeenCalledWith(
      'fcm-token',
      expect.objectContaining({ title: 'Bridge Failed: 1 USDC' }),
    );
    expect(failed.portfolio.refreshPortfolio).not.toHaveBeenCalled();

    const testnet = setup({
      ...base,
      direction: BridgeDirection.EVM_TO_STELLAR,
      sourceChain: 'sepolia',
      destinationChain: null,
    });
    await testnet.service.handleFinal('t1');
    expect(testnet.notifications.sendNotification).toHaveBeenCalledWith(
      'fcm-token',
      expect.objectContaining({ body: 'Sepolia → Stellar' }),
    );
    expect(testnet.portfolio.refreshPortfolio).not.toHaveBeenCalled();
  });

  it('is triggered by the repository final-status hook', async () => {
    const { repository, fire } = setup(null);
    fire(base);
    await new Promise((r) => setImmediate(r));
    expect(repository.claimFinalNotification).toHaveBeenCalledWith('t1');
  });
});

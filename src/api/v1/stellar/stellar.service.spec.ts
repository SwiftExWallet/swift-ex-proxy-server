import { Test, TestingModule } from '@nestjs/testing';
import { StellarService } from './stellar.service';

describe('StellarService', () => {
  const originalEnv = process.env;
  let service: StellarService;

  beforeEach(async () => {
    // The constructor builds a Horizon server from RPC_STELLAR; set it so the
    // test does not depend on the local environment.
    process.env = {
      ...originalEnv,
      RPC_STELLAR: 'https://horizon-testnet.stellar.org',
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [StellarService],
    }).compile();

    service = module.get<StellarService>(StellarService);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

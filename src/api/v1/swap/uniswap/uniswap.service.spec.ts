jest.mock('@ethersproject/providers', () => ({ JsonRpcProvider: jest.fn() }));
import { JsonRpcProvider } from '@ethersproject/providers';
import { BigNumber } from '@ethersproject/bignumber';
jest.mock('@uniswap/smart-order-router', () => ({
  AlphaRouter: jest.fn(),
  SwapType: {
    SWAP_ROUTER_02: 'SWAP_ROUTER_02',
  },
}));

jest.mock('axios', () => ({
  ...jest.requireActual('axios'),
  __esModule: true,
  default: {
    ...jest.requireActual('axios').default,
    post: jest.fn(),
  },
}));

import axios from 'axios';
import { ethers } from 'ethers';
import { ChainId } from '../../common/enums/chain.enum';
import { ResolvedSwapQuoteDto } from '../../common/dto/swapQuote.dto';
import { ProviderErrorCode } from '../../common/utils/provider-error.util';
import { UniswapService } from './uniswap.service';

describe('UniswapService', () => {
  const providerService = {
    getChainRpcUrl: jest.fn(),
  };
  const tokenMetadataService = {
    normalizeSwapQuote: jest.fn(),
  };
  let service: UniswapService;

  const resolvedDto = {
    tokenIn: {
      address: '0x1111111111111111111111111111111111111111',
      symbol: 'ETH',
      decimals: '18',
      chainId: ChainId.ETH,
    },
    tokenOut: {
      address: '0x2222222222222222222222222222222222222222',
      symbol: 'USDC',
      decimals: '6',
      chainId: ChainId.ETH,
    },
    amount: '1',
    recipient: '0x3333333333333333333333333333333333333333',
  } as ResolvedSwapQuoteDto;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.UNISWAP_API_KEY;
    delete process.env.UNISWAP_API_BASE_URL;
    service = new UniswapService(
      providerService as any,
      tokenMetadataService as any,
    );
  });

  it('posts cross-chain gas-paid quote requests to the Trading API', async () => {
    const crossChainDto = {
      ...resolvedDto,
      tokenOut: {
        ...resolvedDto.tokenOut,
        chainId: ChainId.BSC,
      },
      slippage: 1,
    };
    const quote = { routing: 'CHAINED', quoteId: 'uniswap-cross-chain' };
    process.env.UNISWAP_API_KEY = 'test-uniswap-api-key';
    process.env.UNISWAP_API_BASE_URL =
      'https://trade-api.gateway.uniswap.org/v1';
    (axios.post as jest.Mock).mockResolvedValue({ data: quote });

    await expect(service.getSwapQuote(crossChainDto)).resolves.toEqual(quote);

    expect(axios.post).toHaveBeenCalledWith(
      'https://trade-api.gateway.uniswap.org/v1/quote',
      {
        amount: '1000000000000000000',
        slippageTolerance: 1,
        swapper: crossChainDto.recipient,
        tokenIn: crossChainDto.tokenIn.address,
        tokenInChainId: ChainId.ETH,
        tokenOut: crossChainDto.tokenOut.address,
        tokenOutChainId: ChainId.BSC,
        type: 'EXACT_INPUT',
      },
      expect.objectContaining({
        headers: expect.objectContaining({
          accept: 'application/json',
          'content-type': 'application/json',
          'x-api-key': 'test-uniswap-api-key',
        }),
      }),
    );
  });

  it('returns stable provider errors when swap transaction build fails upstream', async () => {
    jest
      .spyOn(service, 'getQuote')
      .mockRejectedValue(new Error('private provider route failure'));

    await expect(service.buildSwapTx(resolvedDto)).rejects.toMatchObject({
      response: {
        code: ProviderErrorCode.RouteNotFound,
        message: 'No provider route was found for this request.',
      },
    });
  });

  it.each([false, true])(
    'bumps new swap fees once (native input: %s)',
    async (native) => {
      const feeData = {
        maxFeePerGas: BigNumber.from('30'),
        maxPriorityFeePerGas: BigNumber.from('5'),
      };
      (JsonRpcProvider as unknown as jest.Mock).mockImplementation(() => ({
        getTransactionCount: jest.fn().mockResolvedValue(7),
        getFeeData: jest.fn().mockResolvedValue(feeData),
      }));
      jest.spyOn(service, 'getQuote').mockResolvedValue({
        methodParameters: {
          to: '0x4444444444444444444444444444444444444444',
          calldata: '0x1234',
          value: '0x0',
        },
      } as any);
      const txs = await service.buildSwapTx({
        ...resolvedDto,
        tokenIn: {
          ...resolvedDto.tokenIn,
          address: native
            ? '0x0000000000000000000000000000000000000000'
            : resolvedDto.tokenIn.address,
        },
      });
      expect(txs).toHaveLength(native ? 1 : 2);
      txs.forEach((tx, index) => {
        expect(tx).toMatchObject({
          maxFeePerGas: '36',
          maxPriorityFeePerGas: '6',
          nonce: 7 + index,
          gasLimit: !native && index === 0 ? '76056' : '220000',
        });
      });
      expect(feeData.maxFeePerGas.toString()).toBe('30');
    },
  );

  it('quotes minimum received with 0.5% slippage, matching the router tolerance', () => {
    expect((service as any).getMinimumReceived('100', 6)).toBe('99.500000');
    expect((service as any).getMinimumReceived('2', 2)).toBe('1.99');
  });

  it('approves exactly the swap input amount, not an unlimited allowance', async () => {
    (JsonRpcProvider as unknown as jest.Mock).mockImplementation(() => ({
      getTransactionCount: jest.fn().mockResolvedValue(7),
      getFeeData: jest.fn().mockResolvedValue({
        maxFeePerGas: BigNumber.from('30'),
        maxPriorityFeePerGas: BigNumber.from('5'),
      }),
    }));
    const router = '0x4444444444444444444444444444444444444444';
    jest.spyOn(service, 'getQuote').mockResolvedValue({
      methodParameters: { to: router, calldata: '0x1234', value: '0x0' },
    } as any);

    const txs = await service.buildSwapTx({
      ...resolvedDto,
      tokenIn: { ...resolvedDto.tokenIn, decimals: '6' },
      amount: '0.4',
    });

    const erc20 = new ethers.Interface([
      'function approve(address spender,uint256 amount)',
    ]);
    const [spender, amount] = erc20.decodeFunctionData(
      'approve',
      txs[0].data as string,
    );
    expect(spender.toLowerCase()).toBe(router);
    expect(amount.toString()).toBe('400000');
  });

  it('uses the node priority fee, so L2 fees stay near the network gas price', async () => {
    // Arbitrum-like: base fee 0.02 gwei, eth_maxPriorityFeePerGas 0. ethers v5 getFeeData()
    // would report a 1.5 gwei tip and maxFee ~1.54 gwei.
    const send = jest.fn().mockResolvedValue('0x0');
    (JsonRpcProvider as unknown as jest.Mock).mockImplementation(() => ({
      getTransactionCount: jest.fn().mockResolvedValue(7),
      getFeeData: jest.fn().mockResolvedValue({
        lastBaseFeePerGas: BigNumber.from('20000000'),
        maxFeePerGas: BigNumber.from('1540000000'),
        maxPriorityFeePerGas: BigNumber.from('1500000000'),
      }),
      send,
    }));
    jest.spyOn(service, 'getQuote').mockResolvedValue({
      methodParameters: {
        to: '0x4444444444444444444444444444444444444444',
        calldata: '0x1234',
        value: '0x0',
      },
    } as any);

    const txs = await service.buildSwapTx(resolvedDto);

    expect(send).toHaveBeenCalledWith('eth_maxPriorityFeePerGas', []);
    txs.forEach((tx) => {
      // (2 * 20000000 + 0) * 1.2 = 48000000 wei, within 3x of a 20000000 network price.
      expect(tx).toMatchObject({
        maxFeePerGas: '48000000',
        maxPriorityFeePerGas: '0',
      });
    });
  });

  it('normalizes and wraps swap transaction builds', async () => {
    const txs = [{ to: '0x4444444444444444444444444444444444444444' }];
    tokenMetadataService.normalizeSwapQuote.mockResolvedValue(resolvedDto);
    jest.spyOn(service, 'buildSwapTx').mockResolvedValue(txs as any);

    await expect(service.buildSwapResponse(resolvedDto)).resolves.toEqual({
      success: true,
      data: txs,
    });

    expect(tokenMetadataService.normalizeSwapQuote).toHaveBeenCalledWith(
      resolvedDto,
    );
    expect(service.buildSwapTx).toHaveBeenCalledWith(resolvedDto);
  });
});

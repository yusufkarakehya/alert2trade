// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DEFAULT_BOT, type BotForm } from '../../src/shared/api.js';
import { BotFormEditor } from '../../src/ui/components/BotFormEditor.js';
import { AlertMessagesPanel } from '../../src/ui/components/AlertMessagesPanel.js';
import { createMockBridge } from '../../src/ui/mock.js';
import { setLanguage, text } from '../../src/ui/text.js';

afterEach(cleanup);

const saved: BotForm = {
  ...DEFAULT_BOT,
  name: 'Test',
  market: 'FUTURES',
  entry: {
    type: 'scaled',
    tiers: [{ offsetPct: 0.2, share: 40 }, { offsetPct: 2, share: 60 }],
    cancelAfterMin: 37,
  },
  maxLongPositions: 0,
  maxShortPositions: 2,
  usdtdGuard: {
    closeLongs: { count: 3, withinMin: 24 },
    closeShorts: { count: 5, withinMin: 42 },
  },
};

function editor(initialForm: BotForm = { ...DEFAULT_BOT, name: 'Test' }) {
  const bridge = createMockBridge('full');
  const call = vi.spyOn(bridge, 'call');
  const { container } = render(
    <BotFormEditor bridge={bridge} futuresEnabled initialForm={initialForm} onSaved={() => {}} />,
  );
  fireEvent.click(screen.getByText(text.bots.form.moreOptionsSummary));
  function change(id: string, value: string) {
    fireEvent.change(container.querySelector('#' + id)!, { target: { value } });
  }
  function submit() {
    fireEvent.submit(container.querySelector('form')!);
    return call;
  }
  return { change, submit };
}

describe('Advanced bot options', () => {
  it('saves scaled orders and the shared timeout', () => {
    const { change, submit } = editor();
    change('bot-entry-type', 'scaled');
    change('entry-share-1', '30');
    fireEvent.click(screen.getByText(text.bots.form.addOrder));
    change('entry-pct-2', '2.5');
    change('bot-entry-cancel', '45');
    fireEvent.click(screen.getByLabelText(text.bots.form.closeLongs));
    expect(submit()).toHaveBeenCalledWith('saveBot', {
      form: {
        ...DEFAULT_BOT,
        name: 'Test',
        entry: {
          type: 'scaled',
          tiers: [{ offsetPct: 0, share: 50 }, { offsetPct: 1, share: 30 }, { offsetPct: 2.5, share: 20 }],
          cancelAfterMin: 45,
        },
        usdtdGuard: { closeLongs: { count: 2, withinMin: 15 }, closeShorts: null },
      },
    });
  });

  it('saves wizard futures choices', () => {
    const bridge = createMockBridge('full');
    const call = vi.spyOn(bridge, 'call');
    const { container } = render(
      <BotFormEditor bridge={bridge} futuresEnabled simple initialForm={saved} onSaved={() => {}} />,
    );
    fireEvent.change(container.querySelector('#bot-leverage')!, { target: { value: '2' } });
    fireEvent.change(container.querySelector('#bot-margin-mode')!, { target: { value: 'cross' } });
    fireEvent.change(container.querySelector('#bot-sl')!, { target: { value: '30' } });
    fireEvent.submit(container.querySelector('form')!);
    expect(call).toHaveBeenCalledWith('saveBot', {
      form: expect.objectContaining({ leverage: 2, marginMode: 'cross', stopLossPct: 30 }),
    });
  });

  it('accepts comma decimals and updates page language', () => {
    try {
      setLanguage('tr');
      const { change, submit } = editor(saved);
      change('bot-size', '150,5');
      change('bot-sl', '1,5');
      change('entry-share-0', '40,5');
      change('entry-share-1', '59,5');
      expect(submit()).toHaveBeenCalledWith('saveBot', {
        form: expect.objectContaining({ sizeUsdt: 150.5, stopLossPct: 1.5 }),
      });
      expect(document.documentElement.lang).toBe('tr');
    } finally {
      setLanguage('en');
    }
  });

  it('opens advanced errors', () => {
    const { change, submit } = editor(saved);
    const details = document.querySelector('details')!;
    details.open = false;
    change('entry-share-1', '30');
    expect(submit()).not.toHaveBeenCalled();
    expect(details.open).toBe(true);
  });

  it('shows a share error and blocks saving', () => {
    const { change, submit } = editor(saved);
    change('entry-share-1', '30');
    expect(submit()).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(text.bots.form.shareHint);
  });

  it('drops futures limits and short protection on spot', () => {
    const { change, submit } = editor(saved);
    change('bot-leverage', '');
    change('bot-market', 'SPOT');
    expect(submit()).toHaveBeenCalledWith('saveBot', {
      form: {
        ...saved,
        market: 'SPOT',
        maxLongPositions: null,
        maxShortPositions: null,
        usdtdGuard: { ...saved.usdtdGuard, closeShorts: null },
      },
    });
  });

  it('preserves all saved options including zero', () => {
    expect(editor(saved).submit()).toHaveBeenCalledWith('saveBot', { form: saved });
  });

  it('shows both protection messages for the sample futures bot', async () => {
    render(<AlertMessagesPanel bridge={createMockBridge('full')} botId={2} />);
    await screen.findByText(text.bots.form.guardTitle);
    for (const action of ['usdtd_up', 'usdtd_down']) {
      const field = screen.getByDisplayValue(new RegExp(action)) as HTMLTextAreaElement;
      expect(JSON.parse(field.value)).toMatchObject({ action, symbol: 'USDT.D' });
    }
  });
});

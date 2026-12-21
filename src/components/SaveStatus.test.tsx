import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SaveStatus } from '~/components/SaveStatus';

describe('SaveStatus', () => {
  it('renders nothing before the first change', () => {
    const { container } = render(
      <SaveStatus state={{ status: 'idle', error: null }} onRetry={() => {}} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('announces pending, saving and saved states via a stable live region (no flicker remount)', () => {
    const { rerender } = render(
      <SaveStatus state={{ status: 'pending', error: null }} onRetry={() => {}} />,
    );
    const region = screen.getByRole('status');
    expect(region).toHaveTextContent(/unsaved/i);

    rerender(<SaveStatus state={{ status: 'saving', error: null }} onRetry={() => {}} />);
    expect(screen.getByRole('status')).toHaveTextContent(/saving/i);

    rerender(<SaveStatus state={{ status: 'saved', error: null }} onRetry={() => {}} />);
    expect(screen.getByRole('status')).toHaveTextContent(/saved/i);
  });

  it('shows an accessible error with a working retry action', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    render(
      <SaveStatus state={{ status: 'error', error: 'network down' }} onRetry={onRetry} />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(/network down/);
    await user.click(screen.getByRole('button', { name: /retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('replaces raw RPC and fetch errors with plain offline copy', () => {
    render(
      <SaveStatus
        state={{
          status: 'error',
          error: 'Workout save failed (save_workout): TypeError: Failed to fetch',
        }}
        onRetry={() => {}}
      />,
    );

    const alert = screen.getByRole('alert');
    expect(alert.textContent).not.toMatch(/save_workout|TypeError|Failed to fetch/i);
    expect(alert).toHaveTextContent(/saved on this device.*offline/i);
  });

  it('does not say "Workout not saved" when the workout is saved on this device', () => {
    const { rerender } = render(
      <SaveStatus
        state={{ status: 'error', error: 'Workout save failed (save_workout): TypeError: Failed to fetch' }}
        onRetry={() => {}}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(/saved on this device/i);
    expect(screen.getByRole('alert')).not.toHaveTextContent(/not saved/i);

    rerender(<SaveStatus state={{ status: 'error', error: null }} onRetry={() => {}} />);
    expect(screen.getByRole('alert')).toHaveTextContent(/saved on this device/i);
    expect(screen.getByRole('alert')).not.toHaveTextContent(/not saved/i);

    rerender(
      <SaveStatus
        state={{ status: 'error', error: 'Workout save refused: no active session' }}
        onRetry={() => {}}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(/saved on this device/i);
    expect(screen.getByRole('alert')).not.toHaveTextContent(/not saved/i);
  });

  it('keeps the "Workout not saved" prefix for a plain message that does not say it was kept', () => {
    render(<SaveStatus state={{ status: 'error', error: 'network down' }} onRetry={() => {}} />);
    expect(screen.getByRole('alert')).toHaveTextContent(/workout not saved: network down/i);
  });
});

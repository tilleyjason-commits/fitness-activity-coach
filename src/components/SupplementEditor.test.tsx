import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SupplementEditor } from '~/components/SupplementEditor';
import type { UserSupplement } from '~/lib/types';

const supplement: UserSupplement = {
  id: 'supp-2',
  user_id: 'user-1',
  slug: 'x9y8-custom',
  name: 'Ashwagandha',
  dose_amount: null,
  dose_unit: null,
  instructions: 'before bed',
  active: true,
  sort_order: 0,
  created_at: '2026-07-01T00:00:00Z',
  updated_at: '2026-07-01T00:00:00Z',
};

const onSave = vi.fn();
const onCancel = vi.fn();
const onDelete = vi.fn();

function renderEditor() {
  return render(
    <SupplementEditor supplement={supplement} onSave={onSave} onCancel={onCancel} onDelete={onDelete} />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('SupplementEditor delete confirmation focus', () => {
  it('moves focus to Keep on open, names the dialog by its question, and locks the form', async () => {
    const user = userEvent.setup();
    renderEditor();

    await user.click(screen.getByRole('button', { name: /^delete$/i }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveAttribute('aria-labelledby');
    expect(dialog).toHaveAttribute('aria-describedby');
    expect(dialog).toHaveAccessibleName('Delete Ashwagandha?');
    expect(dialog).toHaveAccessibleDescription(/check-in history/i);
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: /^keep$/i }));

    // Save and the inputs cannot run alongside the pending delete.
    expect(screen.getByRole('button', { name: /^save$/i })).toBeDisabled();
    expect(screen.getByLabelText(/^name$/i)).toBeDisabled();
  });

  it('returns focus to Delete on Keep', async () => {
    const user = userEvent.setup();
    renderEditor();

    await user.click(screen.getByRole('button', { name: /^delete$/i }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: /^keep$/i }));

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^delete$/i }));
    expect(screen.getByRole('button', { name: /^save$/i })).toBeEnabled();
  });

  it('cancels on Escape and returns focus to Delete', async () => {
    const user = userEvent.setup();
    renderEditor();

    await user.click(screen.getByRole('button', { name: /^delete$/i }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    await user.keyboard('{Escape}');

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^delete$/i }));
  });

  it('shows the error and returns focus to Delete when the delete fails', async () => {
    const user = userEvent.setup();
    onDelete.mockRejectedValue(new Error('delete blocked'));
    renderEditor();

    await user.click(screen.getByRole('button', { name: /^delete$/i }));
    await user.click(screen.getByRole('button', { name: /delete ashwagandha/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('delete blocked');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^delete$/i }));
  });
});

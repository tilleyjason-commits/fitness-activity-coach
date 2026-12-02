import { beforeEach, expect, it, vi } from 'vitest';
import { calculatePhotoMacros } from './db';

const { encodeMealPhoto, getSession, invoke } = vi.hoisted(() => ({
  encodeMealPhoto: vi.fn(), getSession: vi.fn(), invoke: vi.fn(),
}));
vi.mock('./meal-photo', () => ({ encodeMealPhoto }));
vi.mock('./supabase', () => ({ supabase: { auth: { getSession }, functions: { invoke } } }));

const file = new File(['input'], 'private-name.png', { type: 'image/png' });
const photo = 'data:image/jpeg;base64,/9j/2Q==';
const foods = [{ food_name: 'Chicken' }];

beforeEach(() => {
  vi.resetAllMocks();
  encodeMealPhoto.mockResolvedValue(photo);
  getSession.mockResolvedValue({ data: { session: { user: { id: 'owner' }, access_token: 'test-token' } } });
  invoke.mockResolvedValue({ data: { foods }, error: null });
});

it('sends only the prepared photo and slot with the verified owner session', async () => {
  const { signal } = new AbortController();
  expect(await calculatePhotoMacros(file, 'lunch', 'owner', signal)).toEqual({ foods });
  expect(invoke).toHaveBeenCalledExactlyOnceWith('calculate-macros', {
    body: { photo, meal_slot: 'lunch' },
    headers: { Authorization: 'Bearer test-token' },
    signal,
  });
});

it('never sends the photo if the current session belongs to a different account after encoding', async () => {
  getSession.mockResolvedValue({ data: { session: { user: { id: 'another-user' }, access_token: 'other-token' } } });
  await expect(calculatePhotoMacros(file, 'lunch', 'owner', new AbortController().signal)).rejects.toThrow(/sign in/i);
  expect(invoke).not.toHaveBeenCalled();
});

it('does not send a photo if the card is left while it is being prepared', async () => {
  const controller = new AbortController();
  encodeMealPhoto.mockImplementationOnce(async () => {
    controller.abort();
    return photo;
  });
  await expect(calculatePhotoMacros(file, 'lunch', 'owner', controller.signal)).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
});

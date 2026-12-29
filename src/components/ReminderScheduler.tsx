import { useEffect, useState } from 'react';
import { useAuth } from '~/context/AuthContext';
import { useProfile } from '~/context/ProfileContext';
import { resolveMealTiming } from '~/lib/constants';
import {
  buildTodayReminders,
  getReminderPrefs,
  scheduleTodayReminders,
  subscribeToReminderPrefs,
} from '~/lib/reminders';
import type { Profile } from '~/lib/types';

/**
 * Non-visual: schedules today's opt-in coaching reminders (see
 * src/lib/reminders.ts), again whenever the settings or the training time
 * change. Renders nothing.
 */
export function ReminderScheduler() {
  const { user } = useAuth();
  const { profile } = useProfile();
  const userId = user?.id;
  // The shared profile turns null when a later read fails offline. Keep the
  // last known one, so its reminders stay and no default time is guessed.
  const [known, setKnown] = useState<{ userId: string; profile: Profile } | null>(null);

  useEffect(() => {
    if (userId && profile) setKnown({ userId, profile });
  }, [userId, profile]);

  useEffect(() => {
    if (!userId || known?.userId !== userId) return;
    const reminders = buildTodayReminders(resolveMealTiming(known.profile));
    let cancel = scheduleTodayReminders(reminders, getReminderPrefs(userId));
    const unsubscribe = subscribeToReminderPrefs(userId, () => {
      cancel();
      cancel = scheduleTodayReminders(reminders, getReminderPrefs(userId));
    });
    return () => {
      unsubscribe();
      cancel();
    };
  }, [userId, known]);

  return null;
}

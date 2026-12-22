import { useCallback, useRef, useState } from 'react';

/**
 * Tracks which fields the user changed, for forms that write part of a shared
 * row. Only edited fields are hydrated around and saved, so a failed or stale
 * read can never blank a value the user did not touch.
 */
export function useEditedFields<Field extends string>() {
  const edited = useRef<Set<Field>>(new Set());
  const [nothingToSave, setNothingToSave] = useState(false);

  const markEdited = useCallback((field: Field) => {
    edited.current.add(field);
    setNothingToSave(false);
  }, []);
  const isEdited = useCallback((field: Field) => edited.current.has(field), []);

  return { markEdited, isEdited, nothingToSave, setNothingToSave };
}

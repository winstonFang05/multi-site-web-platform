// Only sequential lessons implement this order. Other state needs its own policy.
export const keys = Object.freeze({
  course: 'course:progress:v1',
  piano: 'piano:practice:v1',
});

export const mergeProgress = (first, second) => ({
  completed: Math.max(first.completed, second.completed),
});

export function milestone(raw) {
  if (typeof raw !== 'string' || raw.length > 256) return null;
  try {
    const value = JSON.parse(raw);
    const step = value?.completed;
    if (Number.isInteger(step) && step >= 0 && step <= 3 && Object.keys(value).length === 1)
      return step;
  } catch {
    /* Invalid JSON has no milestone. */
  }
  return null;
}

export function submittedStep(key, record) {
  if (
    !Object.values(keys).includes(key) ||
    record?.key !== key ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 0 ||
    record.reset !== false
  )
    return null;
  return milestone(record.value);
}

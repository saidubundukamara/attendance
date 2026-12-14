// Mobile connections drop requests often; try again a few times, waiting a
// little longer each time, before giving up.
export async function retry<T>(
  attempt: () => Promise<T>,
  tries = 4,
  waitMs = 2000,
): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (error) {
      if (i >= tries) throw error;
      await new Promise((resolve) => setTimeout(resolve, waitMs * i));
    }
  }
}

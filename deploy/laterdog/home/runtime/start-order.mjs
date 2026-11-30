export function mountsBesideRestore({ code, compatible, pin, mount, now = () => performance.now() }) {
  const started = now();
  const chosen = Promise.resolve(code).then(async (offered) => ({ offered, pushed: offered && await compatible(offered.launcher) ? offered : null }));
  const mounted = chosen.then(async ({ pushed }) => {
    await pin(pushed?.launcher ?? null);
    const folders = await mount();
    return { folders, ms: now() - started };
  });
  chosen.catch(() => {});
  mounted.catch(() => {});
  return { chosen, mounted };
}

export function showsModelPill({ engaged, menuOpen }: { engaged: boolean; menuOpen: boolean }): boolean {
  return engaged || menuOpen;
}

export function leavesComposer(surface: Element, next: EventTarget | null): boolean {
  return next instanceof Node && !surface.contains(next);
}

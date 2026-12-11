// MiniVault Beta (v2, read only): set once from appInfo before anything is shown. The core
// refuses every change on its own; the UI only says so and hides what cannot be used.
let beta = false;

export function setBeta(on: boolean): void {
  beta = on;
  document.documentElement.toggleAttribute('data-beta', on);
}

/** True in MiniVault Beta: view only, nothing is written to the vault or GitHub. */
export const isBeta = (): boolean => beta;

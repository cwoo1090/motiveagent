/** @typedef {import('../../shared/telegram-chart/contract.ts').PriceChartSnapshot['studies'][number]} Study */
/** @typedef {Study['type']} Indicator */
/** @typedef {Pick<HTMLInputElement, 'checked' | 'disabled' | 'dispatchEvent'>} Control */

/**
 * The quick menu can contain several periods of the same indicator. The
 * catalog toggles that group together and restores its original settings.
 * @param {Study[]} studies
 * @param {Map<number, Control>} averages
 * @param {(study: Study, initial: boolean) => Control} add
 * @param {(type: Indicator) => Promise<Study>} loadDefault
 */
export function studySelection(studies, averages, add, loadDefault) {
  /** @type {Map<Indicator, Control[]>} */
  const controls = new Map();
  /** @type {Map<Indicator, Control[]>} */
  const preferred = new Map();
  /** @type {Map<Indicator, Promise<Control>>} */
  const defaults = new Map();
  /** @type {Map<Indicator, Control>} */
  const unavailable = new Map();
  /** @param {Indicator} type @param {Control} control */
  function register(type, control) {
    controls.set(type, [...(controls.get(type) ?? []), control]);
    if (control.checked)
      preferred.set(type, [...(preferred.get(type) ?? []), control]);
  }
  for (const [period, control] of averages) {
    register("sma", control);
    if (period === 20) defaults.set("sma", Promise.resolve(control));
  }
  for (const study of studies) register(study.type, add(study, true));

  /** @param {Indicator} type */
  function getState(type) {
    if (controls.get(type)?.some((control) => control.checked)) return "on";
    return unavailable.get(type)?.disabled && !preferred.get(type)?.length
      ? "unavailable"
      : "off";
  }
  /** @param {Indicator} type @param {boolean} enabled */
  async function setEnabled(type, enabled) {
    const active = (controls.get(type) ?? []).filter(
      (control) => control.checked
    );
    if (Boolean(active.length) === enabled) return;
    let targets = active;
    if (!enabled) preferred.set(type, active);
    else {
      targets = preferred.get(type) ?? [];
      if (!targets.length) {
        let request = defaults.get(type);
        if (!request) {
          request = loadDefault(type)
            .then((study) => {
              const control = add(study, false);
              register(type, control);
              return control;
            })
            .catch((/** @type {unknown} */ error) => {
              defaults.delete(type);
              throw error;
            });
          defaults.set(type, request);
        }
        const control = await request;
        if (control.disabled) {
          unavailable.set(type, control);
          return;
        }
        targets = [control];
      }
    }
    for (const control of targets) {
      if (control.checked === enabled) continue;
      control.checked = enabled;
      control.dispatchEvent(new Event("change"));
    }
  }
  return { getState, setEnabled };
}

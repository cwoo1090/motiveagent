import {
  indicatorCategories,
  searchIndicatorCatalog,
} from "./indicator-catalog.js";

/** @typedef {ReturnType<typeof searchIndicatorCatalog>[number]['type']} StudyType */
/** @typedef {'on' | 'off' | 'unavailable'} StudyState */

/**
 * @param {{
 *   getState: (type: StudyType) => StudyState,
 *   setEnabled: (type: StudyType, enabled: boolean) => void | Promise<void>,
 * }} controls
 */
export function wireStudyPicker({ getState, setEnabled }) {
  const dialog = document.querySelector("#study-picker");
  const input = document.querySelector("#study-search");
  const trigger = document.querySelector("#add-indicator");
  const menu = document.querySelector("#chart-tools");
  const filters = document.querySelector("#picker-filters");
  const list = document.querySelector("#picker-list");
  const feedback = document.querySelector("#picker-feedback");
  if (
    !(dialog instanceof HTMLDialogElement) ||
    !(input instanceof HTMLInputElement) ||
    !(menu instanceof HTMLDetailsElement) ||
    !trigger ||
    !filters ||
    !list ||
    !feedback
  )
    throw new Error("Missing indicator picker");

  /** @type {Set<StudyType>} */
  const pending = new Set();
  /** @type {Map<StudyType, {button: HTMLButtonElement, mark: HTMLElement}>} */
  const rows = new Map();
  /** @type {typeof indicatorCategories[number] | undefined} */
  let category;
  const categories = [undefined, ...indicatorCategories];
  const categoryButtons = categories.map((value) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = value ?? "전체";
    button.addEventListener("click", () => {
      category = value;
      input.value = "";
      render();
    });
    filters.append(button);
    return button;
  });

  function refresh() {
    for (const [type, { button, mark }] of rows) {
      const state = getState(type);
      const busy = pending.has(type);
      button.setAttribute("aria-pressed", String(state === "on"));
      button.setAttribute(
        "aria-disabled",
        String(busy || state === "unavailable")
      );
      button.setAttribute("aria-busy", String(busy));
      const note = busy
        ? "불러오는 중"
        : state === "unavailable"
          ? "표시할 값 없음"
          : "";
      mark.textContent = note || (state === "on" ? "✓" : "+");
      mark.setAttribute("aria-hidden", String(!note));
    }
  }

  /** @param {StudyType} type */
  const toggle = async (type) => {
    const state = getState(type);
    if (state === "unavailable" || pending.has(type)) return;
    pending.add(type);
    feedback.textContent = "";
    refresh();
    try {
      await setEnabled(type, state !== "on");
    } catch {
      feedback.textContent = "지표를 변경하지 못했어요. 다시 눌러 주세요.";
    } finally {
      pending.delete(type);
      refresh();
    }
  };

  const render = () => {
    categoryButtons.forEach((button, index) => {
      button.setAttribute(
        "aria-pressed",
        String(categories[index] === category)
      );
    });
    list.replaceChildren();
    rows.clear();
    feedback.textContent = "";
    const results = searchIndicatorCatalog(input.value, category);
    for (const pane of ["price", "lower"]) {
      const group = results.filter((item) => item.pane === pane);
      if (!group.length) continue;
      const heading = document.createElement("h3");
      heading.textContent = pane === "price" ? "가격 차트" : "하단 차트";
      list.append(heading);
      for (const { type, name, acronym } of group) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "picker-row";
        const title = document.createElement("span");
        title.className = "picker-name";
        title.textContent = name;
        if (acronym && acronym !== name) {
          const abbr = document.createElement("small");
          abbr.textContent = acronym;
          title.append(" ", abbr);
        }
        const mark = document.createElement("span");
        mark.className = "picker-mark";
        button.append(title, mark);
        button.addEventListener("click", () => {
          void toggle(type);
        });
        rows.set(type, { button, mark });
        list.append(button);
      }
    }
    if (!results.length) {
      feedback.textContent = "일치하는 지표가 없어요.";
    }
    list.scrollTop = 0;
    refresh();
  };
  input.addEventListener("input", () => {
    category = undefined;
    render();
  });
  trigger.addEventListener("click", () => {
    menu.open = false;
    input.value = "";
    category = undefined;
    render();
    dialog.showModal();
    if (window.matchMedia("(hover: hover) and (pointer: fine)").matches)
      input.focus();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    menu.querySelector("summary")?.focus({ preventScroll: true });
  });
  return refresh;
}

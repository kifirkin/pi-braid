/**
 * The collection script evaluated at every width. Separate from capture.ts so
 * the browser loop and the DOM probe stay within module size bounds.
 */

export const COLLECT = `(() => {
  const SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, META: 1, LINK: 1, TITLE: 1, HEAD: 1 };
  const INTERACTIVE_ROLES = {
    button: 1, link: 1, checkbox: 1, radio: 1, switch: 1, tab: 1,
    menuitem: 1, option: 1, slider: 1, spinbutton: 1, textbox: 1,
    combobox: 1, searchbox: 1,
  };
  const STYLE_KEYS = [
    "color", "background-color", "font-size", "font-weight", "line-height",
    "font-family", "margin-top", "margin-right", "margin-bottom", "margin-left",
    "padding-top", "padding-right", "padding-bottom", "padding-left",
    "border-radius", "box-shadow", "display", "visibility", "opacity",
  ];
  const FIELD = (key) => key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());

  window.scrollTo(0, 0);

  const elements = Array.from(document.querySelectorAll("*")).filter(
    (element) => !SKIP[element.tagName],
  );
  const indexOf = new Map();
  elements.forEach((element, index) => indexOf.set(element, index));

  const pathOf = (element) => {
    const segments = [];
    let cursor = element;
    while (cursor && cursor.nodeType === 1) {
      const tag = cursor.tagName.toLowerCase();
      if (tag === "html") {
        segments.unshift("html");
        break;
      }
      let position = 1;
      let sibling = cursor.previousElementSibling;
      while (sibling) {
        if (sibling.tagName === cursor.tagName) position += 1;
        sibling = sibling.previousElementSibling;
      }
      segments.unshift(tag + ":nth-of-type(" + position + ")");
      cursor = cursor.parentElement;
    }
    return segments.join(" > ");
  };

  const isInteractive = (element) => {
    const tag = element.tagName.toLowerCase();
    if (tag === "a") return element.hasAttribute("href");
    if (tag === "button" || tag === "select" || tag === "textarea" || tag === "summary") {
      return !element.disabled;
    }
    if (tag === "input") return element.type !== "hidden" && !element.disabled;
    if (element.hasAttribute("onclick")) return true;
    const role = element.getAttribute("role");
    if (role && INTERACTIVE_ROLES[role]) return true;
    const tabindex = element.getAttribute("tabindex");
    return tabindex !== null && Number(tabindex) >= 0 && element.tabIndex >= 0;
  };

  const collapsed = (value) => (value || "").replace(/\\s+/g, " ").trim();
  const hasPaintedBorder = (style) =>
    ["Top", "Right", "Bottom", "Left"].some((side) => {
      const width = parseFloat(style.getPropertyValue("border-" + side.toLowerCase() + "-width"));
      const kind = style.getPropertyValue("border-" + side.toLowerCase() + "-style");
      return width > 0 && kind !== "none" && kind !== "hidden";
    });
  const accessibleNameOf = (element) => {
    const aria = collapsed(element.getAttribute("aria-label"));
    if (aria !== "") return aria;
    const title = collapsed(element.getAttribute("title"));
    if (title !== "") return title;
    return collapsed(element.textContent);
  };
  const mediaOf = (element) => {
    const tag = element.tagName.toLowerCase();
    if (tag === "img") {
      return {
        kind: "image",
        hasAlt: element.hasAttribute("alt"),
        alt: element.getAttribute("alt"),
        broken: element.complete && element.naturalWidth === 0,
        naturalWidth: element.naturalWidth,
      };
    }
    if (tag === "video") {
      const poster = element.getAttribute("poster");
      return {
        kind: "video",
        hasPoster: poster !== null && poster.trim() !== "",
        hasControls: element.hasAttribute("controls"),
      };
    }
    return undefined;
  };

  const nodes = elements.map((element) => {
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    const ownText = Array.from(element.childNodes)
      .filter((node) => node.nodeType === 3)
      .map((node) => node.data)
      .join(" ")
      .replace(/\\s+/g, " ")
      .trim();
    const parent = element.parentElement;
    const parentIndex = parent !== null && indexOf.has(parent) ? indexOf.get(parent) : null;
    const computed = {};
    for (const key of STYLE_KEYS) {
      computed[FIELD(key)] = style.getPropertyValue(key);
    }
    const borderColor = hasPaintedBorder(style)
      ? style.getPropertyValue("border-color")
      : "";
    computed.borderColor = borderColor;
    const outlineKind = style.getPropertyValue("outline-style");
    const outlineWidth = parseFloat(style.getPropertyValue("outline-width"));
    computed.outlineColor =
      outlineKind !== "none" && outlineWidth > 0
        ? style.getPropertyValue("outline-color")
        : "";
    const tag = element.tagName.toLowerCase();
    const interactive = isInteractive(element);
    const heading = /^h[1-6]$/.test(tag);
    const record = {
      tag,
      path: pathOf(element),
      parent: parentIndex,
      rect: {
        x: rect.x + window.scrollX,
        y: rect.y + window.scrollY,
        width: rect.width,
        height: rect.height,
      },
      style: computed,
      text: ownText,
      textLength: Array.from(ownText).length,
      interactive,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    };
    if (heading || interactive) {
      record.textContent = collapsed(element.textContent);
    }
    if (interactive) {
      record.accessibleName = accessibleNameOf(element);
    }
    const media = mediaOf(element);
    if (media) record.media = media;
    return record;
  });

  let activeAnimationCount = 0;
  const getAnimationsSupported = typeof document.getAnimations === "function";
  if (getAnimationsSupported) {
    try {
      activeAnimationCount = document.getAnimations().filter(
        (animation) => animation.playState !== "finished",
      ).length;
    } catch (_) {
      activeAnimationCount = 0;
    }
  }
  if (!getAnimationsSupported) {
    for (const element of elements) {
      const style = window.getComputedStyle(element);
      if (style.animationName && style.animationName !== "none") {
        activeAnimationCount += 1;
        continue;
      }
      const durations = (style.transitionDuration || "0s")
        .split(",")
        .map((value) => parseFloat(value) || 0);
      if (durations.some((value) => value > 0)) activeAnimationCount += 1;
    }
  }
  const motionSupported = typeof window.matchMedia === "function";
  let prefersReducedMotion = null;
  if (motionSupported) {
    try {
      prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch (_) {
      prefersReducedMotion = null;
    }
  }
  let definesReducedMotion = false;
  let focusVisibleRules = 0;
  const visitRules = (rules) => {
    if (!rules) return;
    for (const rule of Array.from(rules)) {
      try {
        if (rule.cssRules && rule.cssRules.length > 0) visitRules(rule.cssRules);
        const condition = rule.conditionText || (rule.media && rule.media.mediaText) || "";
        if (/prefers-reduced-motion/i.test(condition)) definesReducedMotion = true;
        if (typeof rule.cssText === "string" && /prefers-reduced-motion/i.test(rule.cssText)) {
          definesReducedMotion = true;
        }
        if (typeof rule.selectorText === "string" && /:focus(?:-visible)?\b/.test(rule.selectorText)) {
          focusVisibleRules += 1;
        }
      } catch (_) {}
    }
  };
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      if (sheet.cssRules) visitRules(sheet.cssRules);
    } catch (_) {}
  }
  const fontChecks = {};
  if (document.fonts && typeof document.fonts.check === "function") {
    const primaryOf = (family) => {
      const first = (family || "").split(",")[0] || "";
      return collapsed(first.replace(/^["']|["']$/g, "").replace(/^["']|["']$/g, ""));
    };
    const families = new Set();
    for (const node of nodes) {
      const family = primaryOf(node.style.fontFamily);
      if (family !== "") families.add(family);
    }
    for (const family of Array.from(families).sort()) {
      try {
        fontChecks[family] = document.fonts.check('16px "' + family.replace(/"/g, '\\"') + '"');
      } catch (_) {
        fontChecks[family] = null;
      }
    }
  }

  const htmlBackground = window.getComputedStyle(document.documentElement).backgroundColor;
  const bodyBackground = document.body
    ? window.getComputedStyle(document.body).backgroundColor
    : "rgba(0, 0, 0, 0)";
  const transparent = (value) => !value || value === "transparent" || /^rgba\\(.*,\\s*0\\)$/.test(value);
  const canvasColor = !transparent(htmlBackground)
    ? htmlBackground
    : !transparent(bodyBackground)
      ? bodyBackground
      : "rgb(255, 255, 255)";

  const documentHeight = Math.max(
    document.documentElement.scrollHeight,
    document.body ? document.body.scrollHeight : 0,
    window.innerHeight,
  );

  return JSON.stringify({
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    documentWidth: document.documentElement.scrollWidth,
    documentHeight,
    canvasColor,
    nodes,
    reducedMotion: {
      supported: motionSupported,
      prefersReducedMotion,
      activeAnimationCount,
      definesReducedMotion,
    },
    focus: { focusVisibleRules },
    fontChecks,
  });
})()`;

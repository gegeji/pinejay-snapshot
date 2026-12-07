/**
 * The Isotype icon library for style set 08.
 *
 * Thirty flat silhouettes drawn by hand on the Paper page 「08 Isotype 图标库」
 * (Gerd Arntz's originals are not licensed for reuse). Each body is the inner
 * markup of a 48×48 viewBox; every shape fills with `currentColor`, so the
 * set's color comes from the widget. Parts that must read as separate (wheels,
 * headlights, a screen) are gaps in the shape, never white fills: the Paper
 * drawings painted white circles over the body for car, coal, train and phone,
 * and those are converted here to the same geometry cut out of the body.
 *
 * Authors place an icon with `<svg width=… height=…><use href="#iso-<name>"/></svg>`;
 * the Host injects the symbol sprite.
 */

export interface IsotypeIcon {
  name: string;
  label: string;
  group: '人' | '钱与经济' | '生产与资源' | '生活与文化';
  body: string;
}

const F = 'fill="currentColor"';

export const ISOTYPE_ICONS: readonly IsotypeIcon[] = [
  {
    name: 'person',
    label: '人',
    group: '人',
    body: `<circle cx="24" cy="8" r="6" ${F}/><path d="M16 16H32A4 4 0 0 1 36 20V32H32V46H25V32H23V46H16V32H12V20A4 4 0 0 1 16 16Z" ${F}/>`,
  },
  {
    name: 'woman',
    label: '女性',
    group: '人',
    body: `<circle cx="24" cy="8" r="6" ${F}/><path d="M17 16H31A4 4 0 0 1 35 20V27L38 37H31V46H26V37H22V46H17V37H10L13 27V20A4 4 0 0 1 17 16Z" ${F}/>`,
  },
  {
    name: 'child',
    label: '儿童',
    group: '人',
    body: `<circle cx="24" cy="17" r="5" ${F}/><path d="M18 24H30A3 3 0 0 1 33 27V36H30V46H25V36H23V46H18V36H15V27A3 3 0 0 1 18 24Z" ${F}/>`,
  },
  {
    name: 'elder',
    label: '老人',
    group: '人',
    body: `<circle cx="20" cy="8" r="6" ${F}/><path d="M12 16H28A4 4 0 0 1 32 20V32H28V46H21V32H19V46H12V32H8V20A4 4 0 0 1 12 16Z" ${F}/><path d="M32 25H40V46H37V28H32Z" ${F}/>`,
  },
  {
    name: 'worker',
    label: '工人',
    group: '人',
    body: `<circle cx="24" cy="10" r="5.5" ${F}/><path d="M16 7A8 7 0 0 1 32 7H36V9.5H12V7Z" ${F}/><path d="M16 17H32A4 4 0 0 1 36 21V32H32V46H25V32H23V46H16V32H12V21A4 4 0 0 1 16 17Z" ${F}/>`,
  },
  {
    name: 'farmer',
    label: '农民',
    group: '人',
    body: `<circle cx="24" cy="11" r="5.5" ${F}/><path d="M24 0L32 6H42V8.5H6V6H16Z" ${F}/><path d="M16 18H32A4 4 0 0 1 36 22V32H32V46H25V32H23V46H16V32H12V22A4 4 0 0 1 16 18Z" ${F}/>`,
  },
  {
    name: 'coin',
    label: '硬币',
    group: '钱与经济',
    body: `<path fill-rule="evenodd" d="M24 5A19 19 0 1 1 24 43A19 19 0 1 1 24 5ZM24 9A15 15 0 1 0 24 39A15 15 0 1 0 24 9Z" ${F}/><circle cx="24" cy="24" r="11" ${F}/>`,
  },
  {
    name: 'banknote',
    label: '纸币',
    group: '钱与经济',
    body: `<path fill-rule="evenodd" d="M3 12H45V36H3ZM24 18A6 6 0 1 0 24 30A6 6 0 1 0 24 18ZM8 18V30H11V18ZM37 18V30H40V18Z" ${F}/>`,
  },
  {
    name: 'house',
    label: '住房',
    group: '钱与经济',
    body: `<path d="M24 5L45 22H39V43H28V31H20V43H9V22H3Z" ${F}/>`,
  },
  {
    name: 'factory',
    label: '工厂',
    group: '钱与经济',
    body: `<path d="M4 43V23L14 29V23L24 29V23L32 28V7H40V43Z" ${F}/>`,
  },
  {
    name: 'shop',
    label: '商店',
    group: '钱与经济',
    body: `<path d="M5 7H43L45 18H3Z" ${F}/><path fill-rule="evenodd" d="M7 20H41V43H7ZM20 28V43H28V28Z" ${F}/>`,
  },
  {
    name: 'bank',
    label: '银行',
    group: '钱与经济',
    body: `<path d="M24 4L45 14V18H3V14Z" ${F}/><rect x="7" y="20" width="5" height="17" ${F}/><rect x="16.5" y="20" width="5" height="17" ${F}/><rect x="26.5" y="20" width="5" height="17" ${F}/><rect x="36" y="20" width="5" height="17" ${F}/><rect x="3" y="39" width="42" height="5" ${F}/>`,
  },
  {
    name: 'car',
    label: '汽车',
    group: '钱与经济',
    body: `<path d="M4 33V25L10 23L15 14H33L39 23L44 25V33H40.4226A6.5 6.5 0 0 0 27.5774 33H20.4226A6.5 6.5 0 0 0 7.5774 33Z" ${F}/><circle cx="14" cy="34" r="5" ${F}/><circle cx="34" cy="34" r="5" ${F}/>`,
  },
  {
    name: 'ship',
    label: '货船',
    group: '钱与经济',
    body: `<path d="M3 30H45L39 42H9Z" ${F}/><rect x="27" y="17" width="12" height="11" ${F}/><rect x="31" y="10" width="4" height="6" ${F}/><rect x="7" y="21" width="8" height="7" ${F}/><rect x="17" y="21" width="8" height="7" ${F}/>`,
  },
  {
    name: 'train',
    label: '火车',
    group: '钱与经济',
    body: `<path fill-rule="evenodd" d="M14 4H34A6 6 0 0 1 40 10V36H8V10A6 6 0 0 1 14 4ZM13 10V20H35V10ZM17.5 28A2.5 2.5 0 1 0 12.5 28A2.5 2.5 0 1 0 17.5 28ZM35.5 28A2.5 2.5 0 1 0 30.5 28A2.5 2.5 0 1 0 35.5 28Z" ${F}/><path d="M12 38H19L15 44H8ZM29 38H36L40 44H33Z" ${F}/>`,
  },
  {
    name: 'grain',
    label: '粮食',
    group: '生产与资源',
    body: `<rect x="23" y="12" width="2" height="33" ${F}/><ellipse cx="24" cy="8" rx="3" ry="6" ${F}/><ellipse cx="19" cy="18" rx="3" ry="6" transform="rotate(-35 19 18)" ${F}/><ellipse cx="29" cy="18" rx="3" ry="6" transform="rotate(35 29 18)" ${F}/><ellipse cx="19" cy="27" rx="3" ry="6" transform="rotate(-35 19 27)" ${F}/><ellipse cx="29" cy="27" rx="3" ry="6" transform="rotate(35 29 27)" ${F}/><ellipse cx="19" cy="36" rx="3" ry="6" transform="rotate(-35 19 36)" ${F}/><ellipse cx="29" cy="36" rx="3" ry="6" transform="rotate(35 29 36)" ${F}/>`,
  },
  {
    name: 'cattle',
    label: '牲畜',
    group: '生产与资源',
    body: `<rect x="4" y="16" width="30" height="14" rx="4" ${F}/><path d="M31 15H42L46 22L44 29H37L31 24Z" ${F}/><path d="M33 15L29 8L36 14ZM41 15L45 8L38 14Z" ${F}/><rect x="6" y="28" width="4.5" height="15" ${F}/><rect x="12.5" y="28" width="4.5" height="15" ${F}/><rect x="23" y="28" width="4.5" height="15" ${F}/><rect x="29.5" y="28" width="4.5" height="15" ${F}/><path d="M4 18L1 30H3.5L6 20Z" ${F}/>`,
  },
  {
    name: 'coal',
    label: '煤',
    group: '生产与资源',
    body: `<path d="M8 20L13 13L18 16L23 10L29 15L34 11L40 20Z" ${F}/><path d="M4 21H44L39 37H38.1235A5.5 5.5 0 0 0 27.8765 37H20.1235A5.5 5.5 0 0 0 9.8765 37H9Z" ${F}/><circle cx="15" cy="39" r="4" ${F}/><circle cx="33" cy="39" r="4" ${F}/>`,
  },
  {
    name: 'oil',
    label: '石油',
    group: '生产与资源',
    body: `<path d="M13 5H35A2 2 0 0 1 37 7V15H11V7A2 2 0 0 1 13 5Z" ${F}/><rect x="11" y="18" width="26" height="10" ${F}/><path d="M11 31H37V41A2 2 0 0 1 35 43H13A2 2 0 0 1 11 41Z" ${F}/>`,
  },
  {
    name: 'electricity',
    label: '电力',
    group: '生产与资源',
    body: `<path d="M28 3L9 27H22L19 45L39 19H26Z" ${F}/>`,
  },
  {
    name: 'tree',
    label: '森林',
    group: '生产与资源',
    body: `<circle cx="24" cy="18" r="14" ${F}/><rect x="21" y="28" width="6" height="16" ${F}/>`,
  },
  {
    name: 'water',
    label: '水',
    group: '生产与资源',
    body: `<path d="M24 4C24 4 38 20 38 30A14 14 0 0 1 10 30C10 20 24 4 24 4Z" ${F}/>`,
  },
  {
    name: 'book',
    label: '书',
    group: '生活与文化',
    body: `<path d="M3 10Q13 6 23 11V43Q13 38 3 41Z" ${F}/><path d="M25 11Q35 6 45 10V41Q35 38 25 43Z" ${F}/>`,
  },
  {
    name: 'school',
    label: '学校',
    group: '生活与文化',
    body: `<path d="M24 10L45 21H3Z" ${F}/><path fill-rule="evenodd" d="M6 22H42V43H6ZM20 31V43H28V31Z" ${F}/><rect x="23" y="2" width="2" height="9" ${F}/><path d="M25 2H32L30 4.5L32 7H25Z" ${F}/>`,
  },
  {
    name: 'health',
    label: '医疗',
    group: '生活与文化',
    body: `<path d="M18 6H30V18H42V30H30V42H18V30H6V18H18Z" ${F}/>`,
  },
  {
    name: 'meal',
    label: '饮食',
    group: '生活与文化',
    body: `<path d="M14 19A10 9 0 0 1 34 19Z" ${F}/><path d="M4 21H44A20 18 0 0 1 4 21Z" ${F}/><rect x="17" y="40" width="14" height="4" ${F}/>`,
  },
  {
    name: 'phone',
    label: '手机',
    group: '生活与文化',
    body: `<path fill-rule="evenodd" d="M17 3H31A4 4 0 0 1 35 7V41A4 4 0 0 1 31 45H17A4 4 0 0 1 13 41V7A4 4 0 0 1 17 3ZM16 9V36H32V9ZM26 40.5A2 2 0 1 0 22 40.5A2 2 0 1 0 26 40.5Z" ${F}/>`,
  },
  {
    name: 'computer',
    label: '电脑',
    group: '生活与文化',
    body: `<path fill-rule="evenodd" d="M4 7H44V34H4ZM8 11V30H40V11Z" ${F}/><rect x="20" y="34" width="8" height="6" ${F}/><rect x="13" y="40" width="22" height="3" ${F}/>`,
  },
  {
    name: 'artwork',
    label: '作品',
    group: '生活与文化',
    body: `<path fill-rule="evenodd" d="M5 7H43V41H5ZM10 12V36H38V12Z" ${F}/><path d="M12 34L20 22L26 29L30 25L36 34Z" ${F}/><circle cx="31" cy="17" r="3" ${F}/>`,
  },
  {
    name: 'airplane',
    label: '航空',
    group: '生活与文化',
    body: `<path d="M24 3C26 3 27 5 27 7V18L45 28V32L27 27V38L32 42V45L24 43L16 45V42L21 38V27L3 32V28L21 18V7C21 5 22 3 24 3Z" ${F}/>`,
  },
];

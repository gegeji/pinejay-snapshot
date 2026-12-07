export function DoorFrame() {
  return (
    <g>
      <rect x="22" y="182" width="44" height="118" rx="3" fill="none" stroke="var(--office-frame)" strokeWidth="3.5" />
      <path
        className="office-door"
        d="M66,182 L90,172 L90,308 L66,300 Z"
        fill="var(--office-door)"
        stroke="var(--office-frame)"
        strokeWidth="2.5"
        strokeLinejoin="round"
      />
      <circle cx="85" cy="241" r="2.5" fill="var(--office-frame)" />
    </g>
  );
}

export function PaperPile({ count }: { count: number }) {
  const sheets = [
    <rect
      key="k1"
      x="200"
      y="270"
      width="26"
      height="30"
      rx="2"
      transform="rotate(-6 213 285)"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="1.2"
    />,
    <rect
      key="k2"
      x="222"
      y="272"
      width="26"
      height="30"
      rx="2"
      transform="rotate(8 235 287)"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="1.2"
    />,
    <rect
      key="k3"
      x="244"
      y="270"
      width="26"
      height="30"
      rx="2"
      transform="rotate(-3 257 285)"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="1.2"
    />,
    <rect
      key="k4"
      x="206"
      y="260"
      width="26"
      height="30"
      rx="2"
      transform="rotate(10 219 275)"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="1.2"
    />,
    <rect
      key="k5"
      x="230"
      y="258"
      width="26"
      height="30"
      rx="2"
      transform="rotate(-8 243 273)"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="1.2"
    />,
    <rect
      key="k6"
      x="216"
      y="246"
      width="26"
      height="30"
      rx="2"
      transform="rotate(4 229 261)"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="1.2"
    />,
    <rect
      key="k7"
      x="238"
      y="244"
      width="26"
      height="30"
      rx="2"
      transform="rotate(12 251 259)"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="1.2"
    />,
    <rect
      key="k8"
      x="210"
      y="232"
      width="26"
      height="30"
      rx="2"
      transform="rotate(-10 223 247)"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="1.2"
    />,
    <rect
      key="k9"
      x="228"
      y="228"
      width="26"
      height="30"
      rx="2"
      transform="rotate(6 241 243)"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="1.2"
    />,
    <rect
      key="k10"
      x="218"
      y="214"
      width="26"
      height="30"
      rx="2"
      transform="rotate(-4 231 229)"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="1.2"
    />,
  ];
  return <g>{sheets.slice(0, Math.max(0, Math.min(sheets.length, count)))}</g>;
}

export function Postman() {
  return (
    <g transform="translate(78,185.0) scale(0.3)">
      <path
        fillRule="evenodd"
        d="M121,379C119,377 117,374 115,372C114,369 112,368 108,367C101,365 92,361 92,359C92,356 99,354 108,354L116,355L122,348C141,327 145,321 146,312C147,308 148,304 148,303C148,302 146,300 142,298C138,296 134,294 132,293C130,291 133,288 93,327C80,340 69,350 67,351C59,355 24,350 9,342C1,338 1,339 40,311C53,303 70,291 78,285L93,274L93,258C94,220 108,186 137,148C153,128 158,117 162,87C163,75 166,66 169,61C170,59 170,59 168,58C157,55 143,45 139,35C136,29 137,29 145,30C150,31 160,31 160,31C160,30 157,28 154,25C145,16 142,7 149,9C150,9 170,10 193,10C221,10 237,10 241,11C271,16 293,29 302,46L306,53L316,53C321,54 327,54 329,55C332,56 335,57 337,57C346,57 359,66 359,72C359,79 348,86 336,87C332,87 329,88 327,89C325,91 322,91 313,92C295,94 286,98 278,110C274,115 274,116 278,127C282,138 281,138 293,136C305,134 305,134 303,145C302,150 301,157 300,161L299,168L303,173C315,188 315,207 301,221C297,226 295,227 291,228L287,229L282,244C278,262 277,263 273,264C271,264 269,266 265,271C262,275 256,281 253,285L246,291L250,298C252,302 255,309 257,313C260,320 260,320 271,328C299,349 297,349 310,337C319,328 324,325 332,323C337,322 344,322 345,325C345,326 322,347 312,355C305,360 303,362 301,366C296,374 290,380 288,378C287,375 287,369 288,362L289,358L285,354C277,347 248,328 243,326C240,325 231,321 223,316L209,309L200,309C192,310 191,310 183,315C173,322 164,326 159,327C156,328 141,344 131,358L128,362L130,365C133,368 134,368 144,368C157,369 166,372 170,378C173,383 173,383 148,383L124,383L121,379Z"
        fill="var(--jay-navy)"
      />
      <path
        fillRule="evenodd"
        d="M44,341C35,339 33,338 33,337C33,333 78,303 95,295C111,287 111,287 81,318C58,342 56,344 44,341ZM200,295C197,295 189,292 184,290C173,285 165,284 159,288L156,290L152,286L148,282L150,281C151,281 157,279 162,277C166,275 175,272 181,269L191,264L204,265C224,268 234,268 247,267C254,266 260,266 261,266C263,268 244,284 233,290C220,297 213,298 200,295ZM96,270C96,265 105,240 111,227C131,185 170,150 205,141L208,141L208,152C207,163 205,177 203,192L202,200L194,205C190,207 184,211 180,214C160,225 124,250 107,264C97,271 96,272 96,270ZM224,140C215,138 214,137 223,136C228,135 229,135 233,137C242,141 239,142 224,140ZM258,136C254,128 247,121 236,113C217,101 203,87 203,80C203,73 224,62 238,62C242,62 243,63 246,68C253,81 272,77 272,62C272,59 271,57 269,54C264,49 259,49 244,54C229,59 219,59 209,56C200,53 200,52 208,48C243,28 277,28 291,50L294,54L291,56C281,64 271,78 274,82C274,83 279,85 284,86C295,90 295,91 285,101C273,114 273,115 280,131C282,138 283,138 270,139L259,139L258,136Z"
        fill="var(--jay-blue)"
      />
      <path
        fillRule="evenodd"
        d="M325,85C319,83 313,77 311,73C309,69 311,67 323,61C336,55 345,56 354,65C360,71 361,74 355,79C347,86 335,89 325,85Z"
        fill="var(--jay-nut)"
      />
      <path d="M257,60C255,58 257,56 260,56C262,56 263,59 261,61C259,62 259,62 257,60Z" fill="var(--jay-eye)" />
      <path
        d="M306,79C298,77 298,76 304,73C309,71 309,71 310,72C311,73 313,76 314,77L316,80L314,80C313,80 309,79 306,79Z"
        fill="var(--office-bg)"
      />
      <path
        d="M215,263C198,261 188,260 187,259C186,259 187,254 191,243C200,213 205,184 208,150C208,144 209,139 209,138C210,138 218,139 227,140C250,143 281,143 296,139C300,139 300,139 296,159C292,177 293,177 285,177C269,179 251,185 243,193C236,199 236,200 248,199C258,199 262,200 254,201C247,203 233,207 232,209C229,212 233,213 245,214C259,214 260,215 250,217C240,218 239,219 246,223C255,226 262,228 272,229C276,229 280,229 281,230C282,230 276,257 274,259C271,262 231,265 215,263Z"
        fill="var(--office-paper)"
      />
      <path
        d="M194,148 L242.5,190 L287,142"
        fill="none"
        stroke="var(--office-paper-edge)"
        strokeWidth="4"
        strokeLinejoin="round"
      />
    </g>
  );
}

export function ShelfFrame() {
  return (
    <g>
      <rect x="296" y="150" width="6" height="150" fill="var(--office-frame)" />
      <rect x="386" y="150" width="6" height="150" fill="var(--office-frame)" />
      <rect x="296" y="198" width="96" height="5" fill="var(--office-frame)" />
      <rect x="296" y="246" width="96" height="5" fill="var(--office-frame)" />
      <rect x="296" y="294" width="96" height="5" fill="var(--office-frame)" />
    </g>
  );
}

export function ShelfBooks({ count }: { count: number }) {
  const books = [
    <rect
      key="k11"
      x="305"
      y="170"
      width="9"
      height="28"
      rx="1"
      fill="var(--jay-blue)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k12"
      x="316.5"
      y="166"
      width="9"
      height="32"
      rx="1"
      fill="var(--office-book)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k13"
      x="328"
      y="162"
      width="9"
      height="36"
      rx="1"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k14"
      x="339.5"
      y="170"
      width="9"
      height="28"
      rx="1"
      fill="var(--jay-blue)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k15"
      x="351"
      y="166"
      width="9"
      height="32"
      rx="1"
      fill="var(--office-book)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k16"
      x="362.5"
      y="162"
      width="9"
      height="36"
      rx="1"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k17"
      x="374"
      y="170"
      width="9"
      height="28"
      rx="1"
      fill="var(--jay-blue)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k18"
      x="305"
      y="218"
      width="9"
      height="28"
      rx="1"
      fill="var(--office-book)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k19"
      x="316.5"
      y="214"
      width="9"
      height="32"
      rx="1"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k20"
      x="328"
      y="210"
      width="9"
      height="36"
      rx="1"
      fill="var(--jay-blue)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k21"
      x="339.5"
      y="218"
      width="9"
      height="28"
      rx="1"
      fill="var(--office-book)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k22"
      x="351"
      y="214"
      width="9"
      height="32"
      rx="1"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k23"
      x="362.5"
      y="210"
      width="9"
      height="36"
      rx="1"
      fill="var(--jay-blue)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k24"
      x="305"
      y="266"
      width="9"
      height="28"
      rx="1"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k25"
      x="316.5"
      y="262"
      width="9"
      height="32"
      rx="1"
      fill="var(--jay-blue)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k26"
      x="328"
      y="258"
      width="9"
      height="36"
      rx="1"
      fill="var(--office-book)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k27"
      x="339.5"
      y="266"
      width="9"
      height="28"
      rx="1"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k28"
      x="351"
      y="262"
      width="9"
      height="32"
      rx="1"
      fill="var(--jay-blue)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k29"
      x="362.5"
      y="258"
      width="9"
      height="36"
      rx="1"
      fill="var(--office-book)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
    <rect
      key="k30"
      x="374"
      y="266"
      width="9"
      height="28"
      rx="1"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
      strokeWidth="0.8"
    />,
  ];
  return <g>{books.slice(0, Math.max(0, Math.min(books.length, count)))}</g>;
}

export function DeskWorking() {
  return (
    <g>
      <rect x="422" y="214" width="7" height="46" rx="3.5" fill="var(--office-frame)" />
      <rect x="422" y="258" width="58" height="7" rx="3.5" fill="var(--office-frame)" />
      <rect x="449" y="265" width="6" height="28" fill="var(--office-frame)" />
      <path
        d="M430,298 Q452,288 474,298"
        fill="none"
        stroke="var(--office-frame)"
        strokeWidth="5"
        strokeLinecap="round"
      />
      <rect x="482" y="258" width="100" height="6" rx="3" fill="var(--office-desk)" />
      <rect x="488" y="264" width="5" height="36" rx="2" fill="var(--office-desk)" />
      <rect x="571" y="264" width="5" height="36" rx="2" fill="var(--office-desk)" />
      <path className="office-lamp-glow" d="M564,228 L542,258 L576,258 Z" fill="var(--office-lamp)" opacity={0.3} />
      <rect x="567" y="255" width="12" height="3" rx="1.5" fill="var(--office-frame)" />
      <path d="M572,255 L575,232" fill="none" stroke="var(--office-frame)" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M576,230 Q566,220 556,228 L563,236 Z" fill="var(--office-lamp)" />
      <g className="office-body">
        <g transform="translate(404,155.5) scale(0.3)">
          <path
            fillRule="evenodd"
            d="M28,336C17,333 8,328 8,325C8,323 5,324 56,297C70,289 87,280 92,277L102,271L102,256C104,219 121,180 150,146C162,133 167,126 171,117C174,109 176,104 183,80C185,75 188,69 190,66C194,59 194,59 188,57C175,51 156,22 167,25C176,28 186,30 187,30C187,29 185,27 183,25C177,17 172,7 175,5C176,5 181,6 187,7C192,9 203,11 210,11C217,12 229,14 236,15C281,20 317,42 325,70C326,73 328,75 328,75C329,76 333,76 336,77C340,78 345,80 347,81C350,82 354,84 358,85C371,88 381,101 375,107C369,112 364,113 354,114C350,114 344,114 342,115C340,116 337,116 327,115C306,113 297,116 288,126C282,132 282,130 287,157C291,186 292,203 289,218C286,231 286,232 290,241C296,253 300,256 315,259C332,263 337,267 344,276C348,281 349,282 350,281C351,280 363,255 375,228C379,219 381,215 383,214C387,212 452,212 454,214C456,216 403,333 399,336C397,338 390,338 281,338L164,338L156,334C145,328 136,320 123,305C122,304 112,311 95,325C90,329 84,334 82,335L78,338L57,338C39,338 34,338 28,336ZM469,297C464,294 464,292 470,288L475,284L475,291C475,300 475,300 469,297Z"
            fill="var(--jay-navy)"
          />
          <path
            fillRule="evenodd"
            d="M51,328C36,325 36,325 49,317C72,304 103,290 109,290L111,290L109,293C104,298 75,323 71,326C66,329 63,330 51,328ZM177,320C176,320 176,318 176,315C176,296 151,285 141,299C138,304 137,304 135,299C131,291 131,291 146,286C152,284 162,280 169,277C184,271 183,271 188,277C197,287 212,295 229,299C233,300 237,301 237,301C237,304 214,317 204,319C198,321 178,322 177,320ZM337,303C337,302 337,299 336,298C336,295 337,295 339,298C340,301 339,306 338,306C337,306 337,305 337,303ZM309,283C300,272 296,269 272,264C252,258 241,253 233,246C227,241 227,242 235,232C245,221 253,208 259,196C273,166 270,145 246,121C226,100 218,85 223,78C232,68 261,68 263,78C267,95 293,91 291,75C289,65 282,62 264,65C248,67 240,66 231,62C222,57 221,56 228,53C265,39 302,45 312,68C315,74 315,75 308,78C300,81 295,86 291,92C287,98 287,99 292,101C308,108 309,111 297,118C290,123 283,130 283,133C283,135 285,145 287,157C293,196 292,215 281,245C278,252 276,259 276,259C277,260 281,262 287,265C301,270 308,275 314,282C318,288 319,292 317,292C317,292 313,288 309,283ZM105,266C118,208 183,148 233,148C258,148 261,169 240,191C234,198 231,202 227,210C222,221 221,223 222,229C223,235 222,234 218,227C215,222 211,219 204,218C200,217 164,235 121,260C103,270 104,270 105,266ZM221,66C221,63 222,62 225,62C228,62 231,65 229,66C227,67 222,67 221,66Z"
            fill="var(--jay-blue)"
          />
          <path
            fillRule="evenodd"
            d="M346,113C337,109 326,97 329,93C334,88 351,83 359,85C367,87 377,96 377,102C377,110 357,117 346,113ZM353,97C353,97 352,96 350,96C347,96 346,98 349,98C352,99 353,99 353,97Z"
            fill="var(--jay-nut)"
          />
          <path d="M275,73C275,72 277,69 278,69C281,69 282,72 281,74C279,75 276,75 275,73Z" fill="var(--jay-eye)" />
          <path
            d="M324,101C314,97 313,97 321,95C327,94 327,94 331,100C334,106 334,106 324,101Z"
            fill="var(--office-bg)"
          />
          <path
            d="M325,313C325,308 325,305 323,301C319,291 321,291 329,302C334,309 335,311 334,313C333,318 331,320 328,320L324,320L325,313Z"
            fill="var(--office-bg)"
          />
          <path
            d="M223,321C223,321 224,320 225,320C228,318 238,311 245,306C250,301 252,300 255,300C258,300 262,299 266,299C278,295 284,297 296,310C300,314 304,319 304,319C304,320 289,320 272,320C254,321 236,321 231,322C226,322 223,322 223,321Z"
            fill="var(--office-bg)"
          />
          <path
            d="M310,319C309,319 309,317 309,314C309,312 309,309 308,307C306,301 308,302 314,310C317,315 320,319 320,319C320,320 310,320 310,319Z"
            fill="var(--office-bg)"
          />
        </g>
      </g>
    </g>
  );
}

export function DeskNapping() {
  return (
    <g>
      <rect x="596" y="214" width="7" height="46" rx="3.5" fill="var(--office-frame)" />
      <rect x="596" y="258" width="58" height="7" rx="3.5" fill="var(--office-frame)" />
      <rect x="623" y="265" width="6" height="28" fill="var(--office-frame)" />
      <path
        d="M604,298 Q626,288 648,298"
        fill="none"
        stroke="var(--office-frame)"
        strokeWidth="5"
        strokeLinecap="round"
      />
      <rect x="652" y="258" width="100" height="6" rx="3" fill="var(--office-desk)" />
      <rect x="658" y="264" width="5" height="36" rx="2" fill="var(--office-desk)" />
      <rect x="741" y="264" width="5" height="36" rx="2" fill="var(--office-desk)" />
      <rect x="737" y="255" width="12" height="3" rx="1.5" fill="var(--office-frame)" />
      <path d="M742,255 L745,232" fill="none" stroke="var(--office-frame)" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M746,230 Q736,220 726,228 L733,236 Z" fill="var(--office-frame)" />
      <g className="office-body">
        <g transform="translate(610,187.0) scale(0.3)">
          <path
            fillRule="evenodd"
            d="M27,231C11,225 -0,215 6,212C9,211 67,197 97,190C117,185 118,185 115,183C113,181 115,178 126,165C150,138 188,116 225,108C234,106 239,106 256,106C274,106 278,105 275,103C273,102 268,94 268,91C268,89 268,89 271,89C289,93 291,93 285,88C279,83 272,71 275,70C275,69 280,70 286,71C291,72 304,74 314,75C345,79 360,82 374,89C396,101 410,118 414,137C415,142 416,146 417,146C418,146 422,148 426,150C431,152 436,155 438,157C440,158 443,160 445,161C453,163 462,174 461,181C460,185 454,188 445,189C441,189 438,189 438,190C438,190 440,193 442,196C450,208 451,219 443,227C437,233 442,233 320,233C197,232 208,233 190,226C169,218 141,219 95,229L75,233L54,233C36,233 32,233 27,231ZM380,53C378,52 379,49 385,42C392,33 392,33 385,33C380,33 380,32 380,30C380,28 380,27 390,27C405,27 406,28 396,39C389,48 389,48 396,48C402,48 402,49 402,51C402,53 402,54 391,54C385,54 380,54 380,53ZM411,41C409,39 410,37 418,26C423,21 427,15 427,15C427,14 424,14 419,14L412,14L412,10L412,6L425,6C445,6 445,7 432,23C428,29 424,34 424,34C424,35 428,35 432,35L440,36L440,38L440,42L426,42C416,42 412,42 411,41Z"
            fill="var(--jay-navy)"
          />
          <path
            fillRule="evenodd"
            d="M52,224C36,220 33,219 38,218C39,217 48,215 56,213C80,207 93,205 108,204C129,203 127,205 80,221C64,227 64,227 52,224ZM333,223C333,221 331,220 327,220C323,220 322,219 325,217C327,215 329,215 343,214C361,214 364,215 353,217C350,218 344,220 340,222C333,225 332,226 333,223ZM329,211C329,210 333,207 341,203C348,199 364,196 364,199C364,200 363,200 362,200C359,200 344,205 337,209C331,212 329,213 329,211ZM242,194C212,192 122,180 122,177C122,174 154,157 174,150C220,132 272,138 302,165C318,181 331,189 340,191C344,191 344,192 340,194C337,195 269,195 242,194ZM389,183C389,182 389,182 389,181C390,180 404,182 404,183C404,184 390,184 389,183ZM357,180C335,176 322,165 315,146C310,133 313,129 331,128C342,128 343,127 335,124C328,121 318,113 318,112C320,108 353,104 365,107C380,110 395,121 400,132C405,142 404,144 395,145C388,147 375,156 375,161C375,161 378,164 381,167C387,172 391,176 391,178C391,181 367,183 357,180ZM377,147C381,144 382,139 378,140C367,142 362,140 358,134C355,129 352,129 353,135C353,147 367,153 377,147Z"
            fill="var(--jay-blue)"
          />
          <path
            fillRule="evenodd"
            d="M433,188C426,186 416,173 416,167C416,160 442,158 450,164C461,171 464,182 456,186C451,189 438,190 433,188Z"
            fill="var(--jay-nut)"
          />
          <path
            d="M411,171C407,169 404,167 404,167C402,166 404,165 410,165L416,164L417,168C417,171 418,173 418,174C420,177 418,176 411,171Z"
            fill="var(--office-bg)"
          />
        </g>
      </g>
    </g>
  );
}

export function DeskAway() {
  return (
    <g>
      <rect x="776" y="214" width="7" height="46" rx="3.5" fill="var(--office-frame)" />
      <rect x="776" y="258" width="58" height="7" rx="3.5" fill="var(--office-frame)" />
      <rect x="803" y="265" width="6" height="28" fill="var(--office-frame)" />
      <path
        d="M784,298 Q806,288 828,298"
        fill="none"
        stroke="var(--office-frame)"
        strokeWidth="5"
        strokeLinecap="round"
      />
      <path
        d="M770,212 Q780,208 790,212 Q794,238 796,254 Q788,258 784,252 Q778,260 768,254 Q764,232 770,212 Z"
        fill="var(--office-coat)"
      />
      <path d="M775,211 Q780,222 785,211" fill="none" stroke="var(--office-bg)" strokeWidth="2" strokeLinecap="round" />
      <rect x="832" y="258" width="100" height="6" rx="3" fill="var(--office-desk)" />
      <rect x="838" y="264" width="5" height="36" rx="2" fill="var(--office-desk)" />
      <rect x="921" y="264" width="5" height="36" rx="2" fill="var(--office-desk)" />
      <rect x="917" y="255" width="12" height="3" rx="1.5" fill="var(--office-frame)" />
      <path d="M922,255 L925,232" fill="none" stroke="var(--office-frame)" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M926,230 Q916,220 906,228 L913,236 Z" fill="var(--office-frame)" />
      <rect x="846" y="254" width="34" height="4" rx="2" fill="var(--office-frame)" />
    </g>
  );
}

export function ReviewTable() {
  return (
    <g>
      <rect x="1022" y="254" width="70" height="6" rx="3" fill="var(--office-desk)" />
      <rect x="1028" y="260" width="5" height="40" rx="2" fill="var(--office-desk)" />
      <rect x="1081" y="260" width="5" height="40" rx="2" fill="var(--office-desk)" />
    </g>
  );
}

export function ReviewStack({ count }: { count: number }) {
  const sheets = [
    <rect
      key="k31"
      x="1046"
      y="250"
      width="28"
      height="3.5"
      rx="1.5"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
    />,
    <rect
      key="k32"
      x="1048"
      y="246"
      width="28"
      height="3.5"
      rx="1.5"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
    />,
    <rect
      key="k33"
      x="1046"
      y="242"
      width="28"
      height="3.5"
      rx="1.5"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
    />,
    <rect
      key="k34"
      x="1048"
      y="238"
      width="28"
      height="3.5"
      rx="1.5"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
    />,
    <rect
      key="k35"
      x="1046"
      y="234"
      width="28"
      height="3.5"
      rx="1.5"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
    />,
  ];
  return <g>{sheets.slice(0, Math.max(0, Math.min(sheets.length, count)))}</g>;
}

export function Reviewer() {
  return (
    <g transform="translate(944,182.0) scale(0.3)">
      <path
        fillRule="evenodd"
        d="M130,392C127,387 139,380 156,377C165,375 165,375 165,354L165,336L160,330C158,327 155,322 153,319C150,315 149,313 144,311C141,309 137,307 135,306C133,304 131,303 131,303C130,303 118,318 98,346C79,374 76,377 69,378C61,379 19,377 13,376C1,374 2,372 24,352C82,300 86,296 90,289C92,284 93,282 92,281C92,281 87,279 82,276L73,272L72,265C68,226 90,180 134,134C150,117 154,111 165,94C175,75 177,73 183,67L189,61L184,55C177,49 172,39 171,30C171,22 171,22 182,28C193,33 193,33 189,25C185,17 184,7 186,6C187,6 191,7 194,9C203,14 215,19 234,25C285,42 314,67 317,97C318,104 318,104 326,107C329,108 334,111 338,113C341,115 344,117 346,118C349,118 358,127 360,132C366,143 356,148 332,146C325,145 324,147 327,154C332,165 330,181 323,191C321,194 321,194 322,195C325,197 365,195 375,191C380,190 378,194 368,208C361,216 357,222 357,223C365,243 351,269 331,271C326,272 326,272 321,280C317,287 315,288 313,289C300,291 287,292 274,293L260,293L254,298C251,301 247,304 245,305C242,307 240,310 238,315C236,319 233,324 231,327C226,334 226,336 231,350C236,365 240,374 243,375C244,376 251,376 259,377C277,378 289,384 289,391C289,393 131,394 130,392Z"
        fill="var(--jay-navy)"
      />
      <path
        fillRule="evenodd"
        d="M42,367C39,367 37,366 36,365C35,364 59,340 78,325C87,317 104,305 105,305C106,307 68,363 63,365C60,367 51,368 42,367ZM195,313C189,312 185,310 178,306C172,301 169,301 160,305C153,307 151,306 145,301C140,295 140,296 153,291C174,284 188,276 203,262C208,257 209,257 213,258C217,258 218,258 221,256C222,254 225,253 227,252C231,250 242,238 242,235C241,234 242,234 244,233C250,230 252,227 249,222C248,220 248,218 248,218C248,218 252,214 256,211C264,204 265,203 267,205C270,209 249,249 232,273C222,288 222,287 237,289C243,290 249,291 249,292C250,292 246,296 238,300C222,310 206,315 195,313ZM75,268C75,263 85,239 92,228C115,189 149,164 188,156C228,149 241,171 213,201C209,206 205,210 204,211C203,214 179,223 168,225C159,226 112,248 89,261C78,267 75,269 75,268ZM236,210C235,210 237,205 238,200C244,183 243,157 235,145C234,143 230,137 225,130C212,110 208,97 212,89L215,84L226,85C249,86 254,88 255,95C258,114 283,115 283,97C283,86 277,83 257,82C239,81 231,78 223,70L220,66L222,65C231,62 255,61 269,65C288,69 305,85 306,99L306,102L301,103C294,104 285,109 280,114C276,119 276,120 282,124C287,129 287,130 282,130C257,134 241,166 252,188L255,194L247,203C239,211 237,212 236,210Z"
        fill="var(--jay-blue)"
      />
      <path
        fillRule="evenodd"
        d="M333,146C326,143 316,132 316,125C316,119 339,115 348,119C355,122 363,134 362,140C361,145 343,149 333,146Z"
        fill="var(--jay-nut)"
      />
      <path d="M269,94C267,92 271,88 274,90C275,92 275,92 274,94C273,96 271,96 269,94Z" fill="var(--jay-eye)" />
      <path
        d="M312,130C310,129 306,127 304,126C299,124 301,123 308,123C316,123 316,123 316,125C316,126 317,129 318,130C320,135 319,135 312,130Z"
        fill="var(--office-bg)"
      />
      <g className="office-lens">
        <path
          d="M278,199C258,192 252,166 268,151C287,132 319,142 318,168C318,188 297,205 278,199Z"
          fill="var(--office-paper)"
        />
      </g>
      <path
        d="M258,288C252,288 231,285 230,284C229,284 233,279 237,273C250,255 262,233 269,214C271,208 271,208 278,210C289,212 301,210 312,202C315,200 316,200 336,200C347,199 359,199 362,198C368,197 370,197 368,199C368,201 354,218 350,224C349,226 347,226 338,227C325,228 314,231 306,235C297,240 298,241 309,243C315,243 314,245 304,246C291,248 290,248 290,251C290,253 296,256 301,256C305,256 303,258 299,259C297,259 295,260 295,260C295,263 312,271 319,271C322,271 322,272 317,279L313,285L305,286C287,289 274,289 258,288Z"
        fill="var(--office-paper)"
      />
      <path
        d="M207,384C203,381 196,378 187,377C178,375 178,375 178,353L179,336L182,332C184,329 186,326 187,324C189,321 189,321 195,321L202,321L204,326C205,328 207,331 208,332C212,335 227,374 226,376C225,377 223,378 221,379C218,380 215,382 213,384C209,386 210,386 207,384Z"
        fill="var(--office-bg)"
      />
    </g>
  );
}

export function StampMachine() {
  return (
    <g transform="translate(1096,165.6) scale(0.7)">
      <rect x="-6" y="184" width="52" height="8" rx="2" fill="var(--office-machine)" />
      <rect x="34" y="110" width="8" height="74" fill="var(--office-machine)" />
      <rect x="6" y="110" width="36" height="8" rx="2" fill="var(--office-machine)" />
      <rect className="office-press" x="14" y="118" width="6" height="14" fill="var(--office-machine)" />
      <rect className="office-press" x="4" y="132" width="26" height="12" rx="2" fill="var(--office-machine)" />
      <rect className="office-press" x="6" y="144" width="22" height="4" fill="var(--office-pin)" />
      <circle cx="17" cy="104" r="6" fill="var(--office-pin)" />
      <rect x="15" y="104" width="4" height="8" fill="var(--office-machine)" />
    </g>
  );
}

export function StampedStack({ count }: { count: number }) {
  const sheets = [
    <rect
      key="k36"
      x="1134"
      y="296"
      width="30"
      height="3.5"
      rx="1"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
    />,
    <rect
      key="k37"
      x="1136"
      y="292"
      width="30"
      height="3.5"
      rx="1"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
    />,
    <rect
      key="k38"
      x="1134"
      y="288"
      width="30"
      height="3.5"
      rx="1"
      fill="var(--office-paper)"
      stroke="var(--office-paper-edge)"
    />,
  ];
  return <g>{sheets.slice(0, Math.max(0, Math.min(sheets.length, count)))}</g>;
}

export function WindowFrame() {
  return (
    <g>
      <rect
        x="1070"
        y="26"
        width="92"
        height="100"
        rx="3"
        fill="var(--office-window)"
        stroke="var(--office-frame)"
        strokeWidth="4"
      />
      <path d="M1116,26 V126 M1070,76 H1162" fill="none" stroke="var(--office-frame)" strokeWidth="3" />
    </g>
  );
}

export function Cloud() {
  return (
    <path d="M1084,54 q6,-10 16,-4 q8,-6 14,2 q8,0 6,8 h-34 q-6,-2 -2,-6 z" fill="var(--office-paper)" opacity={0.9} />
  );
}

export function PlaneTrail() {
  return (
    <path
      d="M1104,206 C1036,198 1028,124 1078,106 S1142,80 1146,40"
      fill="none"
      stroke="var(--jay-blue)"
      strokeWidth="2"
      strokeDasharray="5 6"
    />
  );
}

export function Plane() {
  return (
    <g>
      <path
        d="M0,10 L30,0 L12,14 Z"
        fill="var(--office-paper)"
        stroke="var(--office-paper-edge)"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M12,14 L14,22 L18,11" fill="var(--office-paper-edge)" />
    </g>
  );
}

export const PLANE_TRANSFORM = 'translate(1128,36) rotate(-22)';

export function WallBoard() {
  return (
    <rect
      x="1196"
      y="140"
      width="104"
      height="150"
      rx="4"
      fill="var(--office-board)"
      stroke="var(--office-frame)"
      strokeWidth="3"
    />
  );
}

export const WALL_NOTES = [
  <rect
    key="k39"
    x="1206"
    y="152"
    width="24"
    height="26"
    rx="1.5"
    transform="rotate(-4.5 1218 165)"
    fill="var(--office-paper)"
    stroke="var(--office-paper-edge)"
    strokeWidth="1.2"
  />,
  <rect
    key="k40"
    x="1237"
    y="152"
    width="24"
    height="26"
    rx="1.5"
    transform="rotate(-1.5 1249 165)"
    fill="var(--office-paper)"
    stroke="var(--office-paper-edge)"
    strokeWidth="1.2"
  />,
  <rect
    key="k41"
    x="1268"
    y="152"
    width="24"
    height="26"
    rx="1.5"
    transform="rotate(1.5 1280 165)"
    fill="var(--office-paper)"
    stroke="var(--office-paper-edge)"
    strokeWidth="1.2"
  />,
  <rect
    key="k42"
    x="1206"
    y="186"
    width="24"
    height="26"
    rx="1.5"
    transform="rotate(4.5 1218 199)"
    fill="var(--office-paper)"
    stroke="var(--office-paper-edge)"
    strokeWidth="1.2"
  />,
  <rect
    key="k43"
    x="1237"
    y="186"
    width="24"
    height="26"
    rx="1.5"
    transform="rotate(-4.5 1249 199)"
    fill="var(--office-paper)"
    stroke="var(--office-paper-edge)"
    strokeWidth="1.2"
  />,
  <rect
    key="k44"
    x="1268"
    y="186"
    width="24"
    height="26"
    rx="1.5"
    transform="rotate(-1.5 1280 199)"
    fill="var(--office-paper)"
    stroke="var(--office-paper-edge)"
    strokeWidth="1.2"
  />,
  <rect
    key="k45"
    x="1206"
    y="220"
    width="24"
    height="26"
    rx="1.5"
    transform="rotate(1.5 1218 233)"
    fill="var(--office-paper)"
    stroke="var(--office-paper-edge)"
    strokeWidth="1.2"
  />,
  <rect
    key="k46"
    x="1237"
    y="220"
    width="24"
    height="26"
    rx="1.5"
    transform="rotate(4.5 1249 233)"
    fill="var(--office-paper)"
    stroke="var(--office-paper-edge)"
    strokeWidth="1.2"
  />,
  <rect
    key="k47"
    x="1268"
    y="220"
    width="24"
    height="26"
    rx="1.5"
    transform="rotate(-4.5 1280 233)"
    fill="var(--office-paper)"
    stroke="var(--office-paper-edge)"
    strokeWidth="1.2"
  />,
  <rect
    key="k48"
    x="1206"
    y="254"
    width="24"
    height="26"
    rx="1.5"
    transform="rotate(-1.5 1218 267)"
    fill="var(--office-paper)"
    stroke="var(--office-paper-edge)"
    strokeWidth="1.2"
  />,
  <rect
    key="k49"
    x="1237"
    y="254"
    width="24"
    height="26"
    rx="1.5"
    transform="rotate(1.5 1249 267)"
    fill="var(--office-paper)"
    stroke="var(--office-paper-edge)"
    strokeWidth="1.2"
  />,
  <rect
    key="k50"
    x="1268"
    y="254"
    width="24"
    height="26"
    rx="1.5"
    transform="rotate(4.5 1280 267)"
    fill="var(--office-paper)"
    stroke="var(--office-paper-edge)"
    strokeWidth="1.2"
  />,
];
export const WALL_NOTE_LINES = (
  <path
    d="M1211,163 H1224 M1211,169 H1221 M1242,163 H1255 M1242,169 H1252 M1273,163 H1286 M1273,169 H1283 M1211,197 H1224 M1211,203 H1221 M1242,197 H1255 M1242,203 H1252 M1273,197 H1286 M1273,203 H1283 M1211,231 H1224 M1211,237 H1221 M1242,231 H1255 M1242,237 H1252 M1273,231 H1286 M1273,237 H1283 M1211,265 H1224 M1211,271 H1221 M1242,265 H1255 M1242,271 H1252 M1273,265 H1286 M1273,271 H1283"
    fill="none"
    stroke="var(--office-paper-edge)"
    strokeWidth="1.2"
  />
);
export const WALL_PIN_SPOTS: Array<[number, number]> = [
  [1218.0, 155.0],
  [1249.0, 155.0],
  [1280.0, 155.0],
  [1218.0, 189.0],
  [1249.0, 189.0],
  [1280.0, 189.0],
  [1218.0, 223.0],
  [1249.0, 223.0],
  [1280.0, 223.0],
  [1218.0, 257.0],
  [1249.0, 257.0],
  [1280.0, 257.0],
];

export function PoseWalk() {
  return (
    <g>
      <g transform="translate(34,33.6) scale(0.36)">
        <path
          fillRule="evenodd"
          d="M121,379C119,377 117,374 115,372C114,369 112,368 108,367C101,365 92,361 92,359C92,356 99,354 108,354L116,355L122,348C141,327 145,321 146,312C147,308 148,304 148,303C148,302 146,300 142,298C138,296 134,294 132,293C130,291 133,288 93,327C80,340 69,350 67,351C59,355 24,350 9,342C1,338 1,339 40,311C53,303 70,291 78,285L93,274L93,258C94,220 108,186 137,148C153,128 158,117 162,87C163,75 166,66 169,61C170,59 170,59 168,58C157,55 143,45 139,35C136,29 137,29 145,30C150,31 160,31 160,31C160,30 157,28 154,25C145,16 142,7 149,9C150,9 170,10 193,10C221,10 237,10 241,11C271,16 293,29 302,46L306,53L316,53C321,54 327,54 329,55C332,56 335,57 337,57C346,57 359,66 359,72C359,79 348,86 336,87C332,87 329,88 327,89C325,91 322,91 313,92C295,94 286,98 278,110C274,115 274,116 278,127C282,138 281,138 293,136C305,134 305,134 303,145C302,150 301,157 300,161L299,168L303,173C315,188 315,207 301,221C297,226 295,227 291,228L287,229L282,244C278,262 277,263 273,264C271,264 269,266 265,271C262,275 256,281 253,285L246,291L250,298C252,302 255,309 257,313C260,320 260,320 271,328C299,349 297,349 310,337C319,328 324,325 332,323C337,322 344,322 345,325C345,326 322,347 312,355C305,360 303,362 301,366C296,374 290,380 288,378C287,375 287,369 288,362L289,358L285,354C277,347 248,328 243,326C240,325 231,321 223,316L209,309L200,309C192,310 191,310 183,315C173,322 164,326 159,327C156,328 141,344 131,358L128,362L130,365C133,368 134,368 144,368C157,369 166,372 170,378C173,383 173,383 148,383L124,383L121,379Z"
          fill="var(--jay-navy)"
        />
        <path
          fillRule="evenodd"
          d="M44,341C35,339 33,338 33,337C33,333 78,303 95,295C111,287 111,287 81,318C58,342 56,344 44,341ZM200,295C197,295 189,292 184,290C173,285 165,284 159,288L156,290L152,286L148,282L150,281C151,281 157,279 162,277C166,275 175,272 181,269L191,264L204,265C224,268 234,268 247,267C254,266 260,266 261,266C263,268 244,284 233,290C220,297 213,298 200,295ZM96,270C96,265 105,240 111,227C131,185 170,150 205,141L208,141L208,152C207,163 205,177 203,192L202,200L194,205C190,207 184,211 180,214C160,225 124,250 107,264C97,271 96,272 96,270ZM224,140C215,138 214,137 223,136C228,135 229,135 233,137C242,141 239,142 224,140ZM258,136C254,128 247,121 236,113C217,101 203,87 203,80C203,73 224,62 238,62C242,62 243,63 246,68C253,81 272,77 272,62C272,59 271,57 269,54C264,49 259,49 244,54C229,59 219,59 209,56C200,53 200,52 208,48C243,28 277,28 291,50L294,54L291,56C281,64 271,78 274,82C274,83 279,85 284,86C295,90 295,91 285,101C273,114 273,115 280,131C282,138 283,138 270,139L259,139L258,136Z"
          fill="var(--jay-blue)"
        />
        <path
          fillRule="evenodd"
          d="M325,85C319,83 313,77 311,73C309,69 311,67 323,61C336,55 345,56 354,65C360,71 361,74 355,79C347,86 335,89 325,85Z"
          fill="var(--jay-nut)"
        />
        <path d="M257,60C255,58 257,56 260,56C262,56 263,59 261,61C259,62 259,62 257,60Z" fill="var(--jay-eye)" />
        <path
          d="M306,79C298,77 298,76 304,73C309,71 309,71 310,72C311,73 313,76 314,77L316,80L314,80C313,80 309,79 306,79Z"
          fill="var(--office-bg)"
        />
        <path
          d="M215,263C198,261 188,260 187,259C186,259 187,254 191,243C200,213 205,184 208,150C208,144 209,139 209,138C210,138 218,139 227,140C250,143 281,143 296,139C300,139 300,139 296,159C292,177 293,177 285,177C269,179 251,185 243,193C236,199 236,200 248,199C258,199 262,200 254,201C247,203 233,207 232,209C229,212 233,213 245,214C259,214 260,215 250,217C240,218 239,219 246,223C255,226 262,228 272,229C276,229 280,229 281,230C282,230 276,257 274,259C271,262 231,265 215,263Z"
          fill="var(--office-paper)"
        />
        <path
          d="M194,148 L242.5,190 L287,142"
          fill="none"
          stroke="var(--office-paper-edge)"
          strokeWidth="4"
          strokeLinejoin="round"
        />
      </g>
    </g>
  );
}

export function PoseType() {
  return (
    <g>
      <rect x="32" y="86" width="7" height="46" rx="3.5" fill="var(--office-frame)" />
      <rect x="32" y="130" width="58" height="7" rx="3.5" fill="var(--office-frame)" />
      <rect x="59" y="137" width="6" height="28" fill="var(--office-frame)" />
      <path d="M40,170 Q62,160 84,170" fill="none" stroke="var(--office-frame)" strokeWidth="5" strokeLinecap="round" />
      <rect x="112" y="130" width="94" height="6" rx="3" fill="var(--office-desk)" />
      <rect x="118" y="136" width="5" height="36" rx="2" fill="var(--office-desk)" />
      <rect x="195" y="136" width="5" height="36" rx="2" fill="var(--office-desk)" />
      <path d="M188,100 L166,130 L200,130 Z" fill="var(--office-lamp)" opacity={0.3} />
      <rect x="191" y="127" width="12" height="3" rx="1.5" fill="var(--office-frame)" />
      <path d="M196,127 L199,104" fill="none" stroke="var(--office-frame)" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M200,102 Q190,92 180,100 L187,108 Z" fill="var(--office-lamp)" />
      <g transform="translate(8,6.8) scale(0.36)">
        <path
          fillRule="evenodd"
          d="M28,336C17,333 8,328 8,325C8,323 5,324 56,297C70,289 87,280 92,277L102,271L102,256C104,219 121,180 150,146C162,133 167,126 171,117C174,109 176,104 183,80C185,75 188,69 190,66C194,59 194,59 188,57C175,51 156,22 167,25C176,28 186,30 187,30C187,29 185,27 183,25C177,17 172,7 175,5C176,5 181,6 187,7C192,9 203,11 210,11C217,12 229,14 236,15C281,20 317,42 325,70C326,73 328,75 328,75C329,76 333,76 336,77C340,78 345,80 347,81C350,82 354,84 358,85C371,88 381,101 375,107C369,112 364,113 354,114C350,114 344,114 342,115C340,116 337,116 327,115C306,113 297,116 288,126C282,132 282,130 287,157C291,186 292,203 289,218C286,231 286,232 290,241C296,253 300,256 315,259C332,263 337,267 344,276C348,281 349,282 350,281C351,280 363,255 375,228C379,219 381,215 383,214C387,212 452,212 454,214C456,216 403,333 399,336C397,338 390,338 281,338L164,338L156,334C145,328 136,320 123,305C122,304 112,311 95,325C90,329 84,334 82,335L78,338L57,338C39,338 34,338 28,336ZM469,297C464,294 464,292 470,288L475,284L475,291C475,300 475,300 469,297Z"
          fill="var(--jay-navy)"
        />
        <path
          fillRule="evenodd"
          d="M51,328C36,325 36,325 49,317C72,304 103,290 109,290L111,290L109,293C104,298 75,323 71,326C66,329 63,330 51,328ZM177,320C176,320 176,318 176,315C176,296 151,285 141,299C138,304 137,304 135,299C131,291 131,291 146,286C152,284 162,280 169,277C184,271 183,271 188,277C197,287 212,295 229,299C233,300 237,301 237,301C237,304 214,317 204,319C198,321 178,322 177,320ZM337,303C337,302 337,299 336,298C336,295 337,295 339,298C340,301 339,306 338,306C337,306 337,305 337,303ZM309,283C300,272 296,269 272,264C252,258 241,253 233,246C227,241 227,242 235,232C245,221 253,208 259,196C273,166 270,145 246,121C226,100 218,85 223,78C232,68 261,68 263,78C267,95 293,91 291,75C289,65 282,62 264,65C248,67 240,66 231,62C222,57 221,56 228,53C265,39 302,45 312,68C315,74 315,75 308,78C300,81 295,86 291,92C287,98 287,99 292,101C308,108 309,111 297,118C290,123 283,130 283,133C283,135 285,145 287,157C293,196 292,215 281,245C278,252 276,259 276,259C277,260 281,262 287,265C301,270 308,275 314,282C318,288 319,292 317,292C317,292 313,288 309,283ZM105,266C118,208 183,148 233,148C258,148 261,169 240,191C234,198 231,202 227,210C222,221 221,223 222,229C223,235 222,234 218,227C215,222 211,219 204,218C200,217 164,235 121,260C103,270 104,270 105,266ZM221,66C221,63 222,62 225,62C228,62 231,65 229,66C227,67 222,67 221,66Z"
          fill="var(--jay-blue)"
        />
        <path
          fillRule="evenodd"
          d="M346,113C337,109 326,97 329,93C334,88 351,83 359,85C367,87 377,96 377,102C377,110 357,117 346,113ZM353,97C353,97 352,96 350,96C347,96 346,98 349,98C352,99 353,99 353,97Z"
          fill="var(--jay-nut)"
        />
        <path d="M275,73C275,72 277,69 278,69C281,69 282,72 281,74C279,75 276,75 275,73Z" fill="var(--jay-eye)" />
        <path
          d="M324,101C314,97 313,97 321,95C327,94 327,94 331,100C334,106 334,106 324,101Z"
          fill="var(--office-bg)"
        />
        <path
          d="M325,313C325,308 325,305 323,301C319,291 321,291 329,302C334,309 335,311 334,313C333,318 331,320 328,320L324,320L325,313Z"
          fill="var(--office-bg)"
        />
        <path
          d="M223,321C223,321 224,320 225,320C228,318 238,311 245,306C250,301 252,300 255,300C258,300 262,299 266,299C278,295 284,297 296,310C300,314 304,319 304,319C304,320 289,320 272,320C254,321 236,321 231,322C226,322 223,322 223,321Z"
          fill="var(--office-bg)"
        />
        <path
          d="M310,319C309,319 309,317 309,314C309,312 309,309 308,307C306,301 308,302 314,310C317,315 320,319 320,319C320,320 310,320 310,319Z"
          fill="var(--office-bg)"
        />
      </g>
    </g>
  );
}

export function PoseNap() {
  return (
    <g>
      <rect x="20" y="86" width="7" height="46" rx="3.5" fill="var(--office-frame)" />
      <rect x="20" y="130" width="58" height="7" rx="3.5" fill="var(--office-frame)" />
      <rect x="47" y="137" width="6" height="28" fill="var(--office-frame)" />
      <path d="M28,170 Q50,160 72,170" fill="none" stroke="var(--office-frame)" strokeWidth="5" strokeLinecap="round" />
      <rect x="96" y="130" width="110" height="6" rx="3" fill="var(--office-desk)" />
      <rect x="102" y="136" width="5" height="36" rx="2" fill="var(--office-desk)" />
      <rect x="195" y="136" width="5" height="36" rx="2" fill="var(--office-desk)" />
      <rect x="191" y="127" width="12" height="3" rx="1.5" fill="var(--office-frame)" />
      <path d="M196,127 L199,104" fill="none" stroke="var(--office-frame)" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M200,102 Q190,92 180,100 L187,108 Z" fill="var(--office-frame)" />
      <g transform="translate(30,44.6) scale(0.36)">
        <path
          fillRule="evenodd"
          d="M27,231C11,225 -0,215 6,212C9,211 67,197 97,190C117,185 118,185 115,183C113,181 115,178 126,165C150,138 188,116 225,108C234,106 239,106 256,106C274,106 278,105 275,103C273,102 268,94 268,91C268,89 268,89 271,89C289,93 291,93 285,88C279,83 272,71 275,70C275,69 280,70 286,71C291,72 304,74 314,75C345,79 360,82 374,89C396,101 410,118 414,137C415,142 416,146 417,146C418,146 422,148 426,150C431,152 436,155 438,157C440,158 443,160 445,161C453,163 462,174 461,181C460,185 454,188 445,189C441,189 438,189 438,190C438,190 440,193 442,196C450,208 451,219 443,227C437,233 442,233 320,233C197,232 208,233 190,226C169,218 141,219 95,229L75,233L54,233C36,233 32,233 27,231ZM380,53C378,52 379,49 385,42C392,33 392,33 385,33C380,33 380,32 380,30C380,28 380,27 390,27C405,27 406,28 396,39C389,48 389,48 396,48C402,48 402,49 402,51C402,53 402,54 391,54C385,54 380,54 380,53ZM411,41C409,39 410,37 418,26C423,21 427,15 427,15C427,14 424,14 419,14L412,14L412,10L412,6L425,6C445,6 445,7 432,23C428,29 424,34 424,34C424,35 428,35 432,35L440,36L440,38L440,42L426,42C416,42 412,42 411,41Z"
          fill="var(--jay-navy)"
        />
        <path
          fillRule="evenodd"
          d="M52,224C36,220 33,219 38,218C39,217 48,215 56,213C80,207 93,205 108,204C129,203 127,205 80,221C64,227 64,227 52,224ZM333,223C333,221 331,220 327,220C323,220 322,219 325,217C327,215 329,215 343,214C361,214 364,215 353,217C350,218 344,220 340,222C333,225 332,226 333,223ZM329,211C329,210 333,207 341,203C348,199 364,196 364,199C364,200 363,200 362,200C359,200 344,205 337,209C331,212 329,213 329,211ZM242,194C212,192 122,180 122,177C122,174 154,157 174,150C220,132 272,138 302,165C318,181 331,189 340,191C344,191 344,192 340,194C337,195 269,195 242,194ZM389,183C389,182 389,182 389,181C390,180 404,182 404,183C404,184 390,184 389,183ZM357,180C335,176 322,165 315,146C310,133 313,129 331,128C342,128 343,127 335,124C328,121 318,113 318,112C320,108 353,104 365,107C380,110 395,121 400,132C405,142 404,144 395,145C388,147 375,156 375,161C375,161 378,164 381,167C387,172 391,176 391,178C391,181 367,183 357,180ZM377,147C381,144 382,139 378,140C367,142 362,140 358,134C355,129 352,129 353,135C353,147 367,153 377,147Z"
          fill="var(--jay-blue)"
        />
        <path
          fillRule="evenodd"
          d="M433,188C426,186 416,173 416,167C416,160 442,158 450,164C461,171 464,182 456,186C451,189 438,190 433,188Z"
          fill="var(--jay-nut)"
        />
        <path
          d="M411,171C407,169 404,167 404,167C402,166 404,165 410,165L416,164L417,168C417,171 418,173 418,174C420,177 418,176 411,171Z"
          fill="var(--office-bg)"
        />
      </g>
    </g>
  );
}

export function PoseReview() {
  return (
    <g>
      <rect x="146" y="122" width="60" height="6" rx="3" fill="var(--office-desk)" />
      <rect x="152" y="128" width="5" height="44" rx="2" fill="var(--office-desk)" />
      <rect x="195" y="128" width="5" height="44" rx="2" fill="var(--office-desk)" />
      <g>
        <rect
          x="166"
          y="118"
          width="28"
          height="3.5"
          rx="1.5"
          fill="var(--office-paper)"
          stroke="var(--office-paper-edge)"
        />
        <rect
          x="168"
          y="114"
          width="28"
          height="3.5"
          rx="1.5"
          fill="var(--office-paper)"
          stroke="var(--office-paper-edge)"
        />
        <rect
          x="166"
          y="110"
          width="28"
          height="3.5"
          rx="1.5"
          fill="var(--office-paper)"
          stroke="var(--office-paper-edge)"
        />
        <rect
          x="168"
          y="106"
          width="28"
          height="3.5"
          rx="1.5"
          fill="var(--office-paper)"
          stroke="var(--office-paper-edge)"
        />
        <rect
          x="166"
          y="102"
          width="28"
          height="3.5"
          rx="1.5"
          fill="var(--office-paper)"
          stroke="var(--office-paper-edge)"
        />
      </g>
      <g transform="translate(6,30.0) scale(0.36)">
        <path
          fillRule="evenodd"
          d="M130,392C127,387 139,380 156,377C165,375 165,375 165,354L165,336L160,330C158,327 155,322 153,319C150,315 149,313 144,311C141,309 137,307 135,306C133,304 131,303 131,303C130,303 118,318 98,346C79,374 76,377 69,378C61,379 19,377 13,376C1,374 2,372 24,352C82,300 86,296 90,289C92,284 93,282 92,281C92,281 87,279 82,276L73,272L72,265C68,226 90,180 134,134C150,117 154,111 165,94C175,75 177,73 183,67L189,61L184,55C177,49 172,39 171,30C171,22 171,22 182,28C193,33 193,33 189,25C185,17 184,7 186,6C187,6 191,7 194,9C203,14 215,19 234,25C285,42 314,67 317,97C318,104 318,104 326,107C329,108 334,111 338,113C341,115 344,117 346,118C349,118 358,127 360,132C366,143 356,148 332,146C325,145 324,147 327,154C332,165 330,181 323,191C321,194 321,194 322,195C325,197 365,195 375,191C380,190 378,194 368,208C361,216 357,222 357,223C365,243 351,269 331,271C326,272 326,272 321,280C317,287 315,288 313,289C300,291 287,292 274,293L260,293L254,298C251,301 247,304 245,305C242,307 240,310 238,315C236,319 233,324 231,327C226,334 226,336 231,350C236,365 240,374 243,375C244,376 251,376 259,377C277,378 289,384 289,391C289,393 131,394 130,392Z"
          fill="var(--jay-navy)"
        />
        <path
          fillRule="evenodd"
          d="M42,367C39,367 37,366 36,365C35,364 59,340 78,325C87,317 104,305 105,305C106,307 68,363 63,365C60,367 51,368 42,367ZM195,313C189,312 185,310 178,306C172,301 169,301 160,305C153,307 151,306 145,301C140,295 140,296 153,291C174,284 188,276 203,262C208,257 209,257 213,258C217,258 218,258 221,256C222,254 225,253 227,252C231,250 242,238 242,235C241,234 242,234 244,233C250,230 252,227 249,222C248,220 248,218 248,218C248,218 252,214 256,211C264,204 265,203 267,205C270,209 249,249 232,273C222,288 222,287 237,289C243,290 249,291 249,292C250,292 246,296 238,300C222,310 206,315 195,313ZM75,268C75,263 85,239 92,228C115,189 149,164 188,156C228,149 241,171 213,201C209,206 205,210 204,211C203,214 179,223 168,225C159,226 112,248 89,261C78,267 75,269 75,268ZM236,210C235,210 237,205 238,200C244,183 243,157 235,145C234,143 230,137 225,130C212,110 208,97 212,89L215,84L226,85C249,86 254,88 255,95C258,114 283,115 283,97C283,86 277,83 257,82C239,81 231,78 223,70L220,66L222,65C231,62 255,61 269,65C288,69 305,85 306,99L306,102L301,103C294,104 285,109 280,114C276,119 276,120 282,124C287,129 287,130 282,130C257,134 241,166 252,188L255,194L247,203C239,211 237,212 236,210Z"
          fill="var(--jay-blue)"
        />
        <path
          fillRule="evenodd"
          d="M333,146C326,143 316,132 316,125C316,119 339,115 348,119C355,122 363,134 362,140C361,145 343,149 333,146Z"
          fill="var(--jay-nut)"
        />
        <path d="M269,94C267,92 271,88 274,90C275,92 275,92 274,94C273,96 271,96 269,94Z" fill="var(--jay-eye)" />
        <path
          d="M312,130C310,129 306,127 304,126C299,124 301,123 308,123C316,123 316,123 316,125C316,126 317,129 318,130C320,135 319,135 312,130Z"
          fill="var(--office-bg)"
        />
        <path
          d="M278,199C258,192 252,166 268,151C287,132 319,142 318,168C318,188 297,205 278,199Z"
          fill="var(--office-paper)"
        />
        <path
          d="M258,288C252,288 231,285 230,284C229,284 233,279 237,273C250,255 262,233 269,214C271,208 271,208 278,210C289,212 301,210 312,202C315,200 316,200 336,200C347,199 359,199 362,198C368,197 370,197 368,199C368,201 354,218 350,224C349,226 347,226 338,227C325,228 314,231 306,235C297,240 298,241 309,243C315,243 314,245 304,246C291,248 290,248 290,251C290,253 296,256 301,256C305,256 303,258 299,259C297,259 295,260 295,260C295,263 312,271 319,271C322,271 322,272 317,279L313,285L305,286C287,289 274,289 258,288Z"
          fill="var(--office-paper)"
        />
        <path
          d="M207,384C203,381 196,378 187,377C178,375 178,375 178,353L179,336L182,332C184,329 186,326 187,324C189,321 189,321 195,321L202,321L204,326C205,328 207,331 208,332C212,335 227,374 226,376C225,377 223,378 221,379C218,380 215,382 213,384C209,386 210,386 207,384Z"
          fill="var(--office-bg)"
        />
      </g>
    </g>
  );
}

export function PoseCheer() {
  return (
    <g>
      <g transform="translate(33,24.6) scale(0.36)">
        <path
          fillRule="evenodd"
          d="M114,406C114,400 125,395 140,392C149,390 150,390 153,373C158,349 158,351 152,339C146,329 146,328 142,328C140,327 138,327 138,328C138,328 125,343 111,360C96,377 83,392 82,393C72,399 14,395 14,388C14,386 28,374 89,325C97,319 99,316 99,314C99,311 101,307 110,292C118,280 124,267 127,256L129,249L127,248C125,248 120,246 114,244C73,231 33,193 19,152C16,143 17,142 24,144C31,147 32,146 27,141C13,126 7,108 5,85C5,70 5,70 16,80C20,84 23,87 23,87C23,87 22,83 20,78C13,58 12,41 18,23C23,8 23,8 37,34C46,50 60,71 72,86C89,109 128,145 135,145C135,145 134,137 131,120C129,107 129,103 130,89C130,87 130,87 126,86C115,83 105,76 100,68C97,62 97,62 110,62C121,62 123,61 119,59C115,58 107,50 105,47C103,42 104,41 119,41C127,40 140,39 152,37C197,29 234,39 248,62L250,66L258,65C262,65 267,65 269,65L272,66L268,69C251,80 251,88 269,96L275,99L272,100C271,100 265,102 260,102C246,105 239,109 234,119C230,126 230,126 238,139C246,153 245,153 253,148C287,127 325,85 354,34C368,9 368,9 372,23C378,41 378,57 371,77C370,82 368,87 368,88C368,88 371,85 375,81C385,72 386,72 386,82C386,103 379,124 366,140C360,147 360,148 367,145C375,142 376,143 373,151C359,192 321,229 280,244L268,248L265,259C260,277 252,292 239,305C235,310 233,313 231,318C229,322 225,331 222,337C215,351 215,350 221,366C230,392 229,391 247,392C265,393 277,399 277,406C277,408 276,408 238,408C212,408 200,407 199,406C199,404 204,398 209,395C215,392 215,391 215,389C214,382 201,350 198,347C197,345 195,341 194,339C192,333 191,332 186,333C182,333 182,334 179,339C177,342 175,346 174,348C172,350 170,354 168,367C163,391 162,390 175,393C187,395 196,401 196,406C196,407 192,408 155,408C116,408 114,407 114,406Z"
          fill="var(--jay-navy)"
        />
        <path
          fillRule="evenodd"
          d="M49,384C42,383 41,383 66,363C84,347 113,327 114,328C116,329 76,381 72,383C68,385 57,386 49,384ZM142,319C141,316 139,313 137,311C132,306 132,306 141,302C163,291 186,269 204,243C236,195 234,149 199,131C178,119 161,105 161,99C161,93 169,87 181,83C190,80 192,80 196,85C206,97 224,91 221,77C218,67 209,66 192,73C179,79 168,80 160,77C154,75 155,74 162,69C189,50 219,47 235,63L240,68L235,73C229,79 223,89 223,94C223,97 224,97 232,99C244,102 246,104 240,111C236,115 231,123 231,126C231,127 234,132 238,139C241,145 248,155 251,162C255,168 258,174 259,175C260,177 261,176 283,154C312,124 325,107 348,72C353,63 358,56 358,56C363,56 357,89 348,106C346,109 345,112 345,113C346,113 357,109 362,106C366,103 367,104 365,110C361,124 352,140 340,152C336,157 332,161 332,161C332,162 336,162 341,162C352,162 352,162 347,171C332,196 299,222 274,230C269,232 269,232 268,240C268,249 265,257 262,263C250,282 246,287 239,295C224,310 215,316 198,320C190,322 189,322 187,321C183,317 171,314 162,314C153,314 151,315 148,319C145,324 144,324 142,319ZM136,234C103,231 60,200 43,168C40,162 41,162 51,162C55,162 59,162 59,161C59,161 56,157 52,153C39,140 31,127 26,112C23,104 24,103 35,109C40,111 44,113 45,113C45,112 44,109 42,104C34,88 30,73 31,62C32,55 33,55 38,63C71,119 119,171 166,201L175,206L175,213C173,230 162,236 136,234Z"
          fill="var(--jay-blue)"
        />
        <g className="office-nut">
          <g transform="translate(6,-70) rotate(-25 281 82)">
            <path
              fillRule="evenodd"
              d="M271,94C266,92 259,87 258,84C255,79 273,67 282,67C292,67 304,74 304,80C304,90 283,99 271,94Z"
              fill="var(--jay-nut)"
            />
          </g>
        </g>
        <path
          d="M262,46 q8,-10 16,-4 M300,52 q8,-6 14,2"
          fill="none"
          stroke="var(--jay-nut)"
          strokeWidth="5"
          strokeLinecap="round"
        />
        <path d="M207,78C206,77 206,74 207,73C209,72 211,76 211,77C210,79 208,80 207,78Z" fill="var(--office-paper)" />
        <path
          d="M257,90C256,90 253,90 250,89C245,89 245,88 251,85C256,82 256,82 260,87C265,91 265,92 257,90Z"
          fill="var(--office-bg)"
        />
      </g>
      <path
        d="M24,40 l-7,-7 M32,28 l-2,-10 M186,44 l9,-5 M190,60 h11"
        fill="none"
        stroke="var(--warning)"
        strokeWidth="2.6"
        strokeLinecap="round"
      />
    </g>
  );
}

export function PoseStamp() {
  return (
    <g>
      <rect x="96" y="132" width="90" height="6" rx="3" fill="var(--office-desk)" />
      <rect x="102" y="138" width="5" height="34" rx="2" fill="var(--office-desk)" />
      <rect x="175" y="138" width="5" height="34" rx="2" fill="var(--office-desk)" />
      <g transform="translate(4,33.6) scale(0.36)">
        <path
          fillRule="evenodd"
          d="M121,379C119,377 117,374 115,372C114,369 112,368 108,367C101,365 92,361 92,359C92,356 99,354 108,354L116,355L122,348C141,327 145,321 146,312C147,308 148,304 148,303C148,302 146,300 142,298C138,296 134,294 132,293C130,291 133,288 93,327C80,340 69,350 67,351C59,355 24,350 9,342C1,338 1,339 40,311C53,303 70,291 78,285L93,274L93,258C94,220 108,186 137,148C153,128 158,117 162,87C163,75 166,66 169,61C170,59 170,59 168,58C157,55 143,45 139,35C136,29 137,29 145,30C150,31 160,31 160,31C160,30 157,28 154,25C145,16 142,7 149,9C150,9 170,10 193,10C221,10 237,10 241,11C271,16 293,29 302,46L306,53L316,53C321,54 327,54 329,55C332,56 335,57 337,57C346,57 359,66 359,72C359,79 348,86 336,87C332,87 329,88 327,89C325,91 322,91 313,92C295,94 286,98 278,110C274,115 274,116 278,127C282,138 281,138 293,136C305,134 305,134 303,145C302,150 301,157 300,161L299,168L303,173C315,188 315,207 301,221C297,226 295,227 291,228L287,229L282,244C278,262 277,263 273,264C271,264 269,266 265,271C262,275 256,281 253,285L246,291L250,298C252,302 255,309 257,313C260,320 260,320 271,328C299,349 297,349 310,337C319,328 324,325 332,323C337,322 344,322 345,325C345,326 322,347 312,355C305,360 303,362 301,366C296,374 290,380 288,378C287,375 287,369 288,362L289,358L285,354C277,347 248,328 243,326C240,325 231,321 223,316L209,309L200,309C192,310 191,310 183,315C173,322 164,326 159,327C156,328 141,344 131,358L128,362L130,365C133,368 134,368 144,368C157,369 166,372 170,378C173,383 173,383 148,383L124,383L121,379Z"
          fill="var(--jay-navy)"
        />
        <path
          fillRule="evenodd"
          d="M44,341C35,339 33,338 33,337C33,333 78,303 95,295C111,287 111,287 81,318C58,342 56,344 44,341ZM200,295C197,295 189,292 184,290C173,285 165,284 159,288L156,290L152,286L148,282L150,281C151,281 157,279 162,277C166,275 175,272 181,269L191,264L204,265C224,268 234,268 247,267C254,266 260,266 261,266C263,268 244,284 233,290C220,297 213,298 200,295ZM96,270C96,265 105,240 111,227C131,185 170,150 205,141L208,141L208,152C207,163 205,177 203,192L202,200L194,205C190,207 184,211 180,214C160,225 124,250 107,264C97,271 96,272 96,270ZM224,140C215,138 214,137 223,136C228,135 229,135 233,137C242,141 239,142 224,140ZM258,136C254,128 247,121 236,113C217,101 203,87 203,80C203,73 224,62 238,62C242,62 243,63 246,68C253,81 272,77 272,62C272,59 271,57 269,54C264,49 259,49 244,54C229,59 219,59 209,56C200,53 200,52 208,48C243,28 277,28 291,50L294,54L291,56C281,64 271,78 274,82C274,83 279,85 284,86C295,90 295,91 285,101C273,114 273,115 280,131C282,138 283,138 270,139L259,139L258,136Z"
          fill="var(--jay-blue)"
        />
        <path
          fillRule="evenodd"
          d="M325,85C319,83 313,77 311,73C309,69 311,67 323,61C336,55 345,56 354,65C360,71 361,74 355,79C347,86 335,89 325,85Z"
          fill="var(--jay-nut)"
        />
        <path d="M257,60C255,58 257,56 260,56C262,56 263,59 261,61C259,62 259,62 257,60Z" fill="var(--jay-eye)" />
        <path
          d="M306,79C298,77 298,76 304,73C309,71 309,71 310,72C311,73 313,76 314,77L316,80L314,80C313,80 309,79 306,79Z"
          fill="var(--office-bg)"
        />
        <path
          d="M215,263C198,261 188,260 187,259C186,259 187,254 191,243C200,213 205,184 208,150C208,144 209,139 209,138C210,138 218,139 227,140C250,143 281,143 296,139C300,139 300,139 296,159C292,177 293,177 285,177C269,179 251,185 243,193C236,199 236,200 248,199C258,199 262,200 254,201C247,203 233,207 232,209C229,212 233,213 245,214C259,214 260,215 250,217C240,218 239,219 246,223C255,226 262,228 272,229C276,229 280,229 281,230C282,230 276,257 274,259C271,262 231,265 215,263Z"
          fill="var(--office-paper)"
        />
      </g>
      <g>
        <rect x="100" y="126" width="44" height="6" rx="3" fill="var(--office-machine)" />
        <rect x="134" y="70" width="7" height="56" rx="3" fill="var(--office-machine)" />
        <rect x="108" y="70" width="33" height="7" rx="3.5" fill="var(--office-machine)" />
        <rect className="office-press" x="115" y="77" width="5" height="22" fill="var(--office-machine)" />
        <rect className="office-press" x="106" y="99" width="22" height="10" rx="3" fill="var(--office-machine)" />
      </g>
      <rect className="office-press" x="108" y="109" width="18" height="3" rx="1" fill="var(--office-pin)" />
      <circle cx="117" cy="64" r="5" fill="var(--office-pin)" />
      <rect x="115.5" y="66" width="3" height="5" fill="var(--office-machine)" />
      <path d="M150,88 l8,-3 M150,98 h9" fill="none" stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" />
    </g>
  );
}

export function PoseOff() {
  return (
    <g>
      <rect x="32" y="86" width="7" height="46" rx="3.5" fill="var(--office-frame)" />
      <rect x="32" y="130" width="58" height="7" rx="3.5" fill="var(--office-frame)" />
      <rect x="59" y="137" width="6" height="28" fill="var(--office-frame)" />
      <path d="M40,170 Q62,160 84,170" fill="none" stroke="var(--office-frame)" strokeWidth="5" strokeLinecap="round" />
      <path
        d="M26,84 Q36,80 46,84 Q50,110 52,126 Q44,130 40,124 Q34,132 24,126 Q20,104 26,84 Z"
        fill="var(--office-coat)"
      />
      <path d="M31,83 Q36,94 41,83" fill="none" stroke="var(--office-bg)" strokeWidth="2" strokeLinecap="round" />
      <rect x="112" y="130" width="94" height="6" rx="3" fill="var(--office-desk)" />
      <rect x="118" y="136" width="5" height="36" rx="2" fill="var(--office-desk)" />
      <rect x="195" y="136" width="5" height="36" rx="2" fill="var(--office-desk)" />
      <rect x="191" y="127" width="12" height="3" rx="1.5" fill="var(--office-frame)" />
      <path d="M196,127 L199,104" fill="none" stroke="var(--office-frame)" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M200,102 Q190,92 180,100 L187,108 Z" fill="var(--office-frame)" />
      <rect x="124" y="126" width="34" height="4" rx="2" fill="var(--office-frame)" />
    </g>
  );
}

export function PoseDoor() {
  return (
    <g>
      <rect x="10" y="54" width="44" height="118" rx="3" fill="none" stroke="var(--office-frame)" strokeWidth="3.5" />
      <path
        d="M54,54 L78,44 L78,180 L54,172 Z"
        fill="var(--office-door)"
        stroke="var(--office-frame)"
        strokeWidth="2.5"
        strokeLinejoin="round"
      />
      <circle cx="73" cy="113" r="2.5" fill="var(--office-frame)" />
      <g transform="translate(70,33.6) scale(0.36)">
        <path
          fillRule="evenodd"
          d="M121,379C119,377 117,374 115,372C114,369 112,368 108,367C101,365 92,361 92,359C92,356 99,354 108,354L116,355L122,348C141,327 145,321 146,312C147,308 148,304 148,303C148,302 146,300 142,298C138,296 134,294 132,293C130,291 133,288 93,327C80,340 69,350 67,351C59,355 24,350 9,342C1,338 1,339 40,311C53,303 70,291 78,285L93,274L93,258C94,220 108,186 137,148C153,128 158,117 162,87C163,75 166,66 169,61C170,59 170,59 168,58C157,55 143,45 139,35C136,29 137,29 145,30C150,31 160,31 160,31C160,30 157,28 154,25C145,16 142,7 149,9C150,9 170,10 193,10C221,10 237,10 241,11C271,16 293,29 302,46L306,53L316,53C321,54 327,54 329,55C332,56 335,57 337,57C346,57 359,66 359,72C359,79 348,86 336,87C332,87 329,88 327,89C325,91 322,91 313,92C295,94 286,98 278,110C274,115 274,116 278,127C282,138 281,138 293,136C305,134 305,134 303,145C302,150 301,157 300,161L299,168L303,173C315,188 315,207 301,221C297,226 295,227 291,228L287,229L282,244C278,262 277,263 273,264C271,264 269,266 265,271C262,275 256,281 253,285L246,291L250,298C252,302 255,309 257,313C260,320 260,320 271,328C299,349 297,349 310,337C319,328 324,325 332,323C337,322 344,322 345,325C345,326 322,347 312,355C305,360 303,362 301,366C296,374 290,380 288,378C287,375 287,369 288,362L289,358L285,354C277,347 248,328 243,326C240,325 231,321 223,316L209,309L200,309C192,310 191,310 183,315C173,322 164,326 159,327C156,328 141,344 131,358L128,362L130,365C133,368 134,368 144,368C157,369 166,372 170,378C173,383 173,383 148,383L124,383L121,379Z"
          fill="var(--jay-navy)"
        />
        <path
          fillRule="evenodd"
          d="M44,341C35,339 33,338 33,337C33,333 78,303 95,295C111,287 111,287 81,318C58,342 56,344 44,341ZM200,295C197,295 189,292 184,290C173,285 165,284 159,288L156,290L152,286L148,282L150,281C151,281 157,279 162,277C166,275 175,272 181,269L191,264L204,265C224,268 234,268 247,267C254,266 260,266 261,266C263,268 244,284 233,290C220,297 213,298 200,295ZM96,270C96,265 105,240 111,227C131,185 170,150 205,141L208,141L208,152C207,163 205,177 203,192L202,200L194,205C190,207 184,211 180,214C160,225 124,250 107,264C97,271 96,272 96,270ZM224,140C215,138 214,137 223,136C228,135 229,135 233,137C242,141 239,142 224,140ZM258,136C254,128 247,121 236,113C217,101 203,87 203,80C203,73 224,62 238,62C242,62 243,63 246,68C253,81 272,77 272,62C272,59 271,57 269,54C264,49 259,49 244,54C229,59 219,59 209,56C200,53 200,52 208,48C243,28 277,28 291,50L294,54L291,56C281,64 271,78 274,82C274,83 279,85 284,86C295,90 295,91 285,101C273,114 273,115 280,131C282,138 283,138 270,139L259,139L258,136Z"
          fill="var(--jay-blue)"
        />
        <path
          fillRule="evenodd"
          d="M325,85C319,83 313,77 311,73C309,69 311,67 323,61C336,55 345,56 354,65C360,71 361,74 355,79C347,86 335,89 325,85Z"
          fill="var(--jay-nut)"
        />
        <path d="M257,60C255,58 257,56 260,56C262,56 263,59 261,61C259,62 259,62 257,60Z" fill="var(--jay-eye)" />
        <path
          d="M306,79C298,77 298,76 304,73C309,71 309,71 310,72C311,73 313,76 314,77L316,80L314,80C313,80 309,79 306,79Z"
          fill="var(--office-bg)"
        />
        <path
          d="M215,263C198,261 188,260 187,259C186,259 187,254 191,243C200,213 205,184 208,150C208,144 209,139 209,138C210,138 218,139 227,140C250,143 281,143 296,139C300,139 300,139 296,159C292,177 293,177 285,177C269,179 251,185 243,193C236,199 236,200 248,199C258,199 262,200 254,201C247,203 233,207 232,209C229,212 233,213 245,214C259,214 260,215 250,217C240,218 239,219 246,223C255,226 262,228 272,229C276,229 280,229 281,230C282,230 276,257 274,259C271,262 231,265 215,263Z"
          fill="var(--office-paper)"
        />
      </g>
    </g>
  );
}

export function PoseCarry() {
  return (
    <g>
      <g transform="translate(33,24.6) scale(0.36)">
        <path
          fillRule="evenodd"
          d="M114,406C114,400 125,395 140,392C149,390 150,390 153,373C158,349 158,351 152,339C146,329 146,328 142,328C140,327 138,327 138,328C138,328 125,343 111,360C96,377 83,392 82,393C72,399 14,395 14,388C14,386 28,374 89,325C97,319 99,316 99,314C99,311 101,307 110,292C118,280 124,267 127,256L129,249L127,248C125,248 120,246 114,244C73,231 33,193 19,152C16,143 17,142 24,144C31,147 32,146 27,141C13,126 7,108 5,85C5,70 5,70 16,80C20,84 23,87 23,87C23,87 22,83 20,78C13,58 12,41 18,23C23,8 23,8 37,34C46,50 60,71 72,86C89,109 128,145 135,145C135,145 134,137 131,120C129,107 129,103 130,89C130,87 130,87 126,86C115,83 105,76 100,68C97,62 97,62 110,62C121,62 123,61 119,59C115,58 107,50 105,47C103,42 104,41 119,41C127,40 140,39 152,37C197,29 233,38 247,61L250,66L260,66C287,66 294,67 301,74C309,82 299,94 283,96C280,96 276,97 274,99C272,100 268,101 261,102C246,105 239,109 234,119C230,126 230,126 238,139C246,153 245,153 253,148C287,127 325,85 354,34C368,9 368,9 372,23C378,41 378,57 371,77C370,82 368,87 368,88C368,88 371,85 375,81C385,72 386,72 386,82C386,103 379,124 366,140C360,147 360,148 367,145C375,142 376,143 373,151C359,192 321,229 280,244L268,248L265,259C260,277 252,292 239,305C235,310 233,313 231,318C229,322 225,331 222,337C215,351 215,350 221,366C230,392 229,391 247,392C265,393 277,399 277,406C277,408 276,408 238,408C212,408 200,407 199,406C199,404 204,398 209,395C215,392 215,391 215,389C214,382 201,350 198,347C197,345 195,341 194,339C192,333 191,332 186,333C182,333 182,334 179,339C177,342 175,346 174,348C172,350 170,354 168,367C163,391 162,390 175,393C187,395 196,401 196,406C196,407 192,408 155,408C116,408 114,407 114,406Z"
          fill="var(--jay-navy)"
        />
        <path
          fillRule="evenodd"
          d="M49,384C42,383 41,383 66,363C84,347 113,327 114,328C116,329 76,381 72,383C68,385 57,386 49,384ZM142,319C141,316 139,313 137,311C132,306 132,306 141,302C163,291 186,269 204,243C236,195 234,149 199,131C178,119 161,105 161,99C161,93 169,87 181,83C190,80 192,80 196,85C206,97 224,91 221,77C218,67 209,66 192,73C179,79 168,80 160,77C154,75 155,74 162,69C189,50 219,47 235,63L240,68L235,73C229,79 223,89 223,94C223,97 224,97 232,99C244,102 246,104 240,111C236,115 231,123 231,126C231,127 234,132 238,139C241,145 248,155 251,162C255,168 258,174 259,175C260,177 261,176 283,154C312,124 325,107 348,72C353,63 358,56 358,56C363,56 357,89 348,106C346,109 345,112 345,113C346,113 357,109 362,106C366,103 367,104 365,110C361,124 352,140 340,152C336,157 332,161 332,161C332,162 336,162 341,162C352,162 352,162 347,171C332,196 299,222 274,230C269,232 269,232 268,240C268,249 265,257 262,263C250,282 246,287 239,295C224,310 215,316 198,320C190,322 189,322 187,321C183,317 171,314 162,314C153,314 151,315 148,319C145,324 144,324 142,319ZM136,234C103,231 60,200 43,168C40,162 41,162 51,162C55,162 59,162 59,161C59,161 56,157 52,153C39,140 31,127 26,112C23,104 24,103 35,109C40,111 44,113 45,113C45,112 44,109 42,104C34,88 30,73 31,62C32,55 33,55 38,63C71,119 119,171 166,201L175,206L175,213C173,230 162,236 136,234Z"
          fill="var(--jay-blue)"
        />
        <path
          fillRule="evenodd"
          d="M271,94C266,92 259,87 258,84C255,79 273,67 282,67C292,67 304,74 304,80C304,90 283,99 271,94Z"
          fill="var(--jay-nut)"
        />
        <path d="M207,78C206,77 206,74 207,73C209,72 211,76 211,77C210,79 208,80 207,78Z" fill="var(--jay-eye)" />
        <path
          d="M257,90C256,90 253,90 250,89C245,89 245,88 251,85C256,82 256,82 260,87C265,91 265,92 257,90Z"
          fill="var(--office-bg)"
        />
      </g>
      <rect x="36" y="37" width="140" height="6" rx="3" fill="var(--office-desk)" />
      <rect x="44" y="7" width="5" height="30" rx="2" fill="var(--office-desk)" />
      <rect x="163" y="7" width="5" height="30" rx="2" fill="var(--office-desk)" />
    </g>
  );
}

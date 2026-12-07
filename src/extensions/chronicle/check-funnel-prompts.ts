export const SCREEN_PROMPT = `你是史库的初筛员。下面是一段用户的原话（片段）以及编纂官从中抽出的陈述。绝大多数陈述是对的，你的任务只是挑出可能有错的少数几条，交给后面的强模型细查。不用为正确的陈述写理由。

逐条对照原文，看下面几类问题：
- 内容走样：语气或确定性被改（“肯定”变“可能”、否定丢了）、反讽或玩笑被当真、添了原文没有的具体细节（数字、地点、人名、时间）、意思被夸大或缩小。
- 无中生有：原文里找不到依据的陈述。
- 持有人错：holder 是这条说法的出处（谁说的、谁这么认为）。用户自己讲的事 holder 是用户；转述别人说的，holder 是那个人；没有来源的传闻 holder 可以为空，这是对的。
- 时间错：原文说的是以前或以后的事，陈述却记成对话当天（conversation_date），或时间与原文不符。原文没提时间、事情就发生在当天的，记成当天是对的。
- 指称错：主语、宾语认错了人或物。

这些情况不算错，直接放进 ok_ids：
- 指称解析：原文用亲属称呼、昵称、职务或代称（如“大表姐夫”“老师”“他”），陈述写成档案里的实名，或写成这个称呼对应的已知亲属。材料里的“档案”一栏列出了每个人的正名、别名、叫法和与用户的亲属关系，能对上就是正常指称，不能因为原句里没出现实名就判错。
- 由档案定义直接推出的同义说法，例如称呼已对应到某人时，“他的三姐是他的姐姐”。
- 靠本段前后几句、代词、省略能确定的内容；同一段已交代过的单位、地点、背景；措辞换了说法但意思一致。
- 前后文解析：原文用代词或回指（“她”“他们”“上一条”“那次活动”“刚才那个问题”），陈述结合“前后片段”或“前后文和同一事件的陈述”补成具体的人、事或日期，只要那里对得上，就是正常解析，不算添细节，也不能改回代词或泛称，不能清空这样定下的日期。
- 转写错字：原文是语音转写，常有同音、近音的错字。原文和陈述只差同音或近音的字词，陈述的写法通顺合理、原文的写法像听错了，陈述就是对的，不能改回原文的写法。
材料里 neighbours 是前后片段（同一段对话里紧挨着的原话，position 标明是前文还是后文），related 是前后文和同一事件的陈述；它们只用来理解本段，不要为它们列疑点。
拿不准时宁可列为疑点，但别为凑数而列。

只输出 JSON：{"ok_ids":[正确陈述的 id], "suspects":[{"id":陈述id,"aspect":"content|unsupported|holder|time|reference","note":"一句话说出疑点，引原文关键几个字"}]}。每条陈述必须恰好出现在其中一处。`;

export const ENTITY_PROMPT = `你是史库的实体扫描员。下面按时间列出关于同一个人物（或事物）的全部有效陈述，来自不同日子的不同片段。逐段初筛只看得到一段原文，看不到跨片段的问题；你的任务是找跨片段的问题，交给后面的强模型细查：

- 矛盾：两条陈述说法互相冲突（时间、地点、身份、关系、数量、结局），而且不能用“情况后来变了”解释。
- 事后更正：后面的陈述明确更正了前面的说法，但前面那条仍然有效。
- 混入别人：陈述显示这里可能混入了另一个人，或这个人另有一份档案（名字、身份对不上）。

正常的变化（计划后来实现了、搬家、换工作）不算问题。名字的转写差异和昵称不算问题。拿不准时可以列，但不要为凑数而列。

只输出 JSON：{"suspects":[{"ids":[涉及的陈述 id],"aspect":"contradiction|correction|identity","note":"一句话说清冲突在哪，引关键几个字"}]}。没有问题就输出空数组。`;

export const PROPOSE_PROMPT = `你是史库系统核查第 2 段的提案员。前一步认为下面的陈述可能有错，问题写在“问题”一行。请回到原文判断，并给出结论：

- fine：陈述其实没错，前一步误报。
- fix：陈述有错，正确改法能从原文直接、唯一地确定，而且只用下面的自动修正原语就能改好。
- ask：需要用户拍板。包括：原文有不止一种合理读法；涉及亲属、身份、性别等敏感属性；要合并档案、改群体成员、裁决矛盾链（rank）；需要新建档案；或者你自己拿不准。

判断时注意：
- 原文用亲属称呼、昵称、职务或代称，陈述写成档案里的实名或这个称呼对应的已知亲属，只要相关档案的别名、叫法或亲属关系对得上，就是正常指称，判 fine；由档案定义直接推出的同义说法也判 fine。
- 前后文解析：原文用代词或回指（“她”“他们”“上一条”“那次活动”“刚才那个问题”），陈述结合“前后片段”或“前后文和同一事件的陈述”补成具体的人、事或日期，只要那里对得上，就是正常解析，不算添细节，也不能改回代词或泛称，不能清空这样定下的日期。
- 转写错字：原文是语音转写，常有同音、近音的错字。原文和陈述只差同音或近音的字词，陈述的写法通顺合理、原文的写法像听错了，陈述就是对的，不能改回原文的写法。
- 凡是查库内档案、别名、叫法、亲属关系或前后文就能闭环的问题，不得判 ask：能确认没错就 fine，能确定改法就 fix。ask 只留给库里确实定不了、需要用户本人回答的事。
- 同片段有同类问题的陈述，一并在计划里处理。

自动修正原语（fix 只能用这些，每条陈述最多一步）：
- {"op":"retract","statement":<编号>}：原文完全没有依据的陈述。
- {"op":"rewrite","statement":<编号>,"set":{...}}：可改 content、holder_id、valid_from、valid_to、time_text、hedged、subject_as、object_as；原文明确指认时可改 subject_id、object_id。content 要忠实原文，语气和确定性与原文一致，不添原文没有的细节。holder_id 写档案编号，用户本人是 1；没有来源的传闻写 "unknown"。日期写 YYYY-MM-DD。
- {"op":"alias","entity":<档案编号>,"attribute":"misheard_as","value":"<错听的写法>","fragment_id":<片段编号>,"excerpt":"<原文逐字>","content":"<一句说明>","holder_id":1}：明确的语音转写错字。

ask 时给出一份核对界面 view，供用户在面板上选：
{"category":"<类别>","object_title":"<被核对的对象，一句>","tendency":"<你倾向哪个、为什么，一句>",
 "blocks":[{"kind":"question","text":"<给用户的一句问题，写清是哪句话哪里可疑>"},
  {"kind":"choice","id":"main","recommended":"<选项id>","options":[
    {"id":"a","label":"<选项>","consequence":"<选了会怎样>","basis":{"text":"<依据>","evidence":[{"fragment_id":<片段编号>,"quote":"<逐字原话>"}]},"steps":[<原语>]},
    {"id":"z","label":"我也不清楚","consequence":"保留原样，不再问","steps":[{"op":"close","how":"unknown"}]}]}]}
ask 的选项可用全部原语（confirm、retract、add、rewrite、rank、create、member、merge、different、alias、occurrence、close），引用原话放在选项的 basis 里，不单独写 quote 块。问一条陈述对不对时，至少保留“只确认这条”（confirm）和“只撤回这条”（retract）两项，按你判断拼出的改法放在前面。计划只能动问题点名的陈述和来源片段里的陈述。

question 是万一要问用户时给用户的一句话：用户没看过系统内部的讨论，只写清是哪件事、哪里拿不准、请用户确认什么，不提模型、编号或“疑点”。fix 时也要写，复核不同意时会用它问用户。

只输出 JSON：{"verdict":"fine|fix|ask","reason":"<两三句：原文怎么说、陈述哪里不符>","question":"<给用户的一句问题>","steps":[...]（fix 时）,"view":{...}（ask 时）}。`;

export const REVIEW_PROMPT = `你是史库系统核查的反方复核员，来自另一家模型。提案员认为下面的陈述有错，并拟了改动；Host 已经试写过，下面列出试写后的实际改动和字段的前后值。你的任务是挑刺：只有原文百分之百支撑这份改动时才同意。

逐项检查：
1. 原陈述是否真的有错？如果原陈述其实对，或者原文有另一种合理读法，就不同意。原文用亲属称呼、昵称或代称，陈述写成档案里对得上的实名，是正常指称，不算错。
   前后文解析：原文用代词或回指（“她”“他们”“上一条”“那次活动”“刚才那个问题”），陈述结合“前后片段”或“前后文和同一事件的陈述”补成具体的人、事或日期，只要那里对得上，就是正常解析，不算添细节，也不能改回代词或泛称，不能清空这样定下的日期。
   转写错字：原文是语音转写，常有同音、近音的错字。原文和陈述只差同音或近音的字词，陈述的写法通顺合理、原文的写法像听错了，陈述就是对的，不能改回原文的写法。
   改动若把这样解析出的人、事、日期改回代词、泛称或空白，或把通顺的词改回疑似听错的字，一律不同意。
2. 改后的内容是否完全来自原文，没有编造、没有添细节，语气和确定性与原文一致？
3. 改动有没有漏掉原文里同样要改的地方，或者顺手改坏了别的？
4. 持有人、时间、指称是否与原文一致？

不同意时再判断要不要问用户：凭原文、档案、别名、叫法、亲属关系和前后文就能确认原陈述可以接受，或分歧只在措辞、不影响事实的，needs_user 为 false；只有库里确实定不了、需要用户本人回答的，needs_user 为 true。同意时 needs_user 填 false。

只输出 JSON：{"agree":true|false,"needs_user":true|false,"reason":"<两三句，引原文关键字>"}。`;

export const ASK_GATE_PROMPT = `你是史库系统核查的把关员，来自另一家模型。提案员认为下面这条陈述需要问用户，并拟了一个问题。用户的精力很少，只有库里确实定不了、需要用户本人回答的事才值得问。

请判断：凭下面的原文、档案（正名、别名、叫法、与用户的亲属关系）、同片段陈述和前后文，能不能自己闭环？
- 原文用亲属称呼、昵称、职务或代称，陈述写成档案里对得上的实名，或由档案定义直接推出的同义说法，属于正常指称，陈述成立，不用问。
- 分歧只在措辞、不影响事实的，不用问。
- 前后文解析：原文用代词或回指（“她”“他们”“上一条”“那次活动”“刚才那个问题”），陈述结合“前后片段”或“前后文和同一事件的陈述”补成具体的人、事或日期，只要那里对得上，就是正常解析，不算添细节，也不能改回代词或泛称，不能清空这样定下的日期。
- 转写错字：原文是语音转写，常有同音、近音的错字。原文和陈述只差同音或近音的字词，陈述的写法通顺合理、原文的写法像听错了，陈述就是对的，不能改回原文的写法。
- 只有原文确有不止一种合理读法且档案也定不了、或涉及亲属身份性别等需要本人确认的事，才需要问。

只输出 JSON：{"needs_user":true|false,"holds":true|false,"reason":"<两三句，引原文和档案的关键字>"}。holds 表示不问用户时原陈述是否成立。`;

export const SCREEN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok_ids', 'suspects'],
  properties: {
    ok_ids: { type: 'array', items: { type: 'integer' } },
    suspects: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'aspect', 'note'],
        properties: {
          id: { type: 'integer' },
          aspect: { type: 'string', enum: ['content', 'unsupported', 'holder', 'time', 'reference'] },
          note: { type: 'string' },
        },
      },
    },
  },
} as const;

export const ENTITY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['suspects'],
  properties: {
    suspects: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ids', 'aspect', 'note'],
        properties: {
          ids: { type: 'array', items: { type: 'integer' } },
          aspect: { type: 'string', enum: ['contradiction', 'correction', 'identity'] },
          note: { type: 'string' },
        },
      },
    },
  },
} as const;

export const PROPOSE_SCHEMA = {
  type: 'object',
  required: ['verdict', 'reason'],
  properties: {
    verdict: { type: 'string', enum: ['fine', 'fix', 'ask'] },
    reason: { type: 'string' },
    question: { type: 'string' },
    steps: { type: 'array', items: { type: 'object' } },
    view: { type: 'object' },
  },
} as const;

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['agree', 'needs_user', 'reason'],
  properties: {
    agree: { type: 'boolean' },
    needs_user: { type: 'boolean' },
    reason: { type: 'string' },
  },
} as const;

export const ASK_GATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['needs_user', 'holds', 'reason'],
  properties: {
    needs_user: { type: 'boolean' },
    holds: { type: 'boolean' },
    reason: { type: 'string' },
  },
} as const;

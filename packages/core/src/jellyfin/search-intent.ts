import type { MetaPreview } from '../db/schemas.js';

export type SearchIntent = 'ordinary' | 'ambiguous' | 'descriptive';

export function directTitleId(term: string): boolean {
  return /^(?:(?:imdb[:\s]*)?tt\d+|tmdb[:\s]+(?:movie[:\s]+|tv[:\s]+)?\d+)$/i.test(
    term.trim()
  );
}

// Only used for comparisons. The original query always goes to the catalogs.
// Keep orthographic signs in Indic scripts, kana voicing and Cyrillic letters.
function fold(text: string) {
  return text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/([\p{Script=Latin}\p{Script=Greek}])\p{M}+/gu, '$1')
    .replace(/[\u064b-\u065f\u0670\u0640]/gu, '')
    .normalize('NFC')
    .replace(/\u200d/gu, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
}

// Match the request itself, independent of the interface or metadata locale.
// Require a topic after a comparison, setting or plot connector. Keep short
// connectors paired with their own language's words for film and series.
const prefixRequests = [
  /^(?:a |an |some )?(?:movies?|films?|shows?|series|tv shows?) (?:like|similar to|about|where|in which|that|featuring|with|set in|based on|in the style of|resembling) /u,
  /^(?:un |une |des |les )?(?:films?|series?) (?:comme|semblables? a|similaires? a|sur|ou|dans (?:lequel|lesquels|laquelle|lesquelles)|qui (?:ressemble|ressemblent) a|qui (?:parle|parlent) de|du genre de|avec) /u,
  /^(?:una? |unas? |um |uns |algumas? )?(?:peliculas?|pel licules?|films?|filmes?|series?) (?:com|como|similares? a|parecid[ao]s? (?:a|com)|sobre|donde|en (?:la|el) que|em que|onde|que tratan de) /u,
  /^(?:un |una |dei )?(?:film|serie) (?:come|simili? a|su|sui|sul|sull|sulla|sulle|in cui|che parlano di) /u,
  /^(?:einen? |eine )?(?:filme?|serien?) (?:wie|ahnlich(?:e)? (?:wie|zu)|uber|in dem|in denen|mit) /u,
  /^(?:een )?(?:films?|series|rolprente) (?:zoals|als|zoals in|over|waarin|die lijken op|soos|oor) /u,
  /^(?:filmer|film|serier|myndir) (?:som|liknande|lik|om|der|hvor|eins og|um) /u,
  /^(?:filmy?|seriale) (?:jak|jako|ako|podobne (?:do|jako|ako)|o|kde|w ktorych) /u,
  /^(?:filmovi|filmovi slicni|filmi|филмови|филми) (?:poput|kao|o|kot|попут|као|като|за|о) /u,
  /^(?:фильмы?|сериалы?) (?:как|про|о|где|похожие на|в которых|с) /u,
  /^(?:фільм[иы]?|серіали) (?:як|на кшталт|схожі на|про|пра|де|дзе) /u,
  /^(?:filme (?:ca|despre)|filma si|filmojn? (?:kiel|pri)|filmid nagu|filmai kaip|filmas (?:ka|par)|elokuv(?:ia|at) kuten|ffilmiau (?:fel|am)|scannain cosuil le|ταινι(?:ες|α) (?:σαν|οπως|για)) /u,
  /^(?:افلام|فيلم|مسلسلات|فیلم(?: ?ها(?:یی|ی)?)?|سریال) (?:مثل|شبيه ب|مشابه|عن|حيث|تشبه|مانند|درباره|شبیه|مشابه با) /u,
  /^(?:סרטים|סרט|סדרות) (?:כמו|על|דומים ל|שבהם) /u,
  /^(?:film|filem|serial) (?:seperti|mirip|serupa dengan|tentang|yang mirip dengan) /u,
  /^(?:mga )?pelikula(?:ng| siha)? (?:tulad ng|katulad ng|gaya ng|tungkol sa|put) /u,
  /^phim (?:giong|tuong tu|nhu|ve|co noi dung) /u,
  /^amafilimu (?:afana (?:na|ne|no)|amayelana )/u,
];

const leadIn =
  /^(?:please |s il te plait )?(?:show me|find me|find|give me|looking for|i m looking for|i am looking for|i want(?: to watch)?|recommend(?: me)?|suggest(?: me)?|je cherche|je recherche|je veux voir|recommande moi|conseille moi|trouve moi|montre moi|recomiendame|busco|quiero ver|quero ver|me recomende|consigliami|cerco|ich suche|empfiehl mir|ik zoek|geef me|посоветуй(?:те)?|покажи|найди|порадь|ابحث عن|اقترح علي|اريد|μου προτεινεις) /u;

// Here the subject precedes the comparison, or scripts join words directly.
const otherRequests = [
  /^.+ (?:bezalako|antzeko) filmak$/u,
  /^.+ (?:hasonlo filmek|მსგავსი ფილმები|сияқты фильмдер|сыяктуу тасмалар|gibi filmler|benzeri filmler)$/u,
  /^.+ (?:মতো|মত|নিয়ে) (?:সিনেমা|ছবি)$/u,
  /^.+ (?:जैसी|जैसे|की तरह|के बारे में) (?:फ़?िल्में?|फिल्मे|सिनेमा|मूवीज)$/u,
  /^.+ (?:ਵਰਗੀਆਂ|ਵਾਂਗ) (?:ਫ਼?ਿਲਮਾਂ|ਫਿਲਮਾਂ)$/u,
  /^.+(?:सारखे|सारखा|बद्दल) चित्रपट$/u,
  /^.+(?:ನಂತಹ|ಹಾಗಿನ|ಕುರಿತ) (?:ಸಿನಿಮಾಗಳು|ಚಲನಚಿತ್ರಗಳು)$/u,
  /^.+ (?:പോലെയുള്ള|പോലുള്ള|പോലെ) സിനിമകൾ$/u,
  /^.+ (?:வகையான|போன்ற|பற்றிய) (?:திரைப்படங்கள்|படங்கள்)$/u,
  /^.+ (?:లాంటి|వంటి|గురించి) సినిమాలు$/u,
  /^.+ (?:වගේ|වැනි|ගැන) චිත්රපට$/u,
  /^.+ ?(?:のような|みたいな|に似た|に似ている|についての|を描いた|が出てくる) ?(?:映画|ドラマ)(?:を(?:教えて|探して|おすすめして))?$/u,
  /^.+ ?(?:같은|비슷한|에 관한|나오는) ?(?:영화|드라마)(?: 추천)?$/u,
  /^(?:请|請)?(?:推荐|推薦|找|我想看)?(?:类似|類似|关于|關於|像|和|跟).+(?:类似|類似|一样|一樣|相似)?的(?:电影|電影|影片|电视剧|電視劇)$/u,
  /^(?:แนะนำ)?(?:หนัง|ภาพยนตร์|ซีรีส์)(?:ที่)?(?:คล้าย(?:กับ)?|เหมือน|เกี่ยวกับ).+/u,
  /^(?:peliculas?|filmes?) (?:que se parecen a|parecidos a) /u,
  /^(?:movies?|films?|series) (?:set during|inspired by|involving|revolving around) /u,
  /^(?:something|what) (?:.+ )?to watch .+/u,
  /^(?:recommend|suggest|find|give me|looking for|i m looking for|i want to watch) (?:.+ )?(?:films|movies|shows|series|something)(?: .+)?$/u,
];

// Medium + category is weaker than a request. Don't infer intent from a
// bare genre, arbitrary plural, or length. Bound compound forms on both ends.
const categories = [
  /^(?:horror|comedy|romantic|action|adventure|fantasy|thriller|drama|animated|christmas|halloween|sci fi|science fiction|family|war|western|romance|time travel|space|zombie|detective) (?:movies|films|shows|series)$/u,
  /^(?:films?|filma|peliculas?|pel licules|filmes?|series?) (?:(?:d |de |di |della )?(?:science fiction|ciencia ficcion|ficcao cientifica|terror|accion|acao|noel|navidad|natal|natale|horror|horor|groaza|fantascienza|aventura|aventure|animacion|animation|action|comedia|comedie|romantiques?|policiers?|fantastiques?|guerre|guerra|amor))$/u,
  /^(?:gruwel|horror|weihnachts|kerst|jule|jul|gyser|skrekk|skrack|action|science fiction|komedie|thriller|familie) ?film(?:e|s|er|ek)?$/u,
  /^(?:filmy|filmi|фильмы|фільмы|фільми|филми) (?:swiateczne|akcji|grozy|fantasy|komediowe|bozicni|ужасов|жахаў|жахів|на ужасите)$/u,
  /^(?:bozicni|hororove|hororaj|horor|хорор|siaubo|sausmu|beldurrezko|sci fi|საშინელებათა|қорқынышты) (?:filmy|filmi|filmoj|filmovi|филмови|filmai|filmas|filmak|ფილმები|фильмдер)$/u,
  /^(?:oudusfilmid|kauhuelokuvat|hryllingsmyndir|scannain uafais|ffilmiau arswyd|ταινιες τρομου|коркунучтуу тасмалар|korku filmleri|aksiyon filmleri|pelikulan krismas|mga pelikulang katatakutan|filem seram|phim kinh di|phim hanh dong|amafilimu asabisayo)$/u,
  /^(?:افلام (?:رعب|اكشن|كوميدية|خيال علمي)|فیلم (?:ترسناک|کمدی)|סרטי (?:אימה|פעולה|קומדיה))$/u,
  /^(?:(?:भूतिया|डरावनी|रोमांटिक|एक्शन) फ़?िल्में|ভৌতিক সিনেমা|ਡਰਾਉਣੀਆਂ ਫ਼?ਿਲਮਾਂ|भयावह चित्रपट|ಭಯಾನಕ (?:ಚಲನಚಿತ್ರಗಳು|ಸಿನಿಮಾಗಳು)|ഹൊറർ സിനിമകൾ|திகில் (?:படங்கள்|திரைப்படங்கள்)|హారర్ సినిమాలు|හොල්මන් චිත්රපට)$/u,
  /^(?:(?:科幻|恐怖|喜剧|喜劇|动作|動作|爱情|愛情|圣诞|聖誕)(?:电影|電影)|(?:ホラー|恋愛|アクション|クリスマス|sf|アニメ)映画|(?:공포|액션|로맨스|크리스마스|sf) ?영화|หนัง(?:ผี|สยองขวัญ|ตลก))$/u,
];

function localIntent(text: string): SearchIntent {
  const subject = text.replace(leadIn, '');
  if (
    prefixRequests.some((pattern) => pattern.test(subject)) ||
    otherRequests.some((pattern) => pattern.test(text))
  )
    return 'descriptive';
  if (categories.some((pattern) => pattern.test(subject))) {
    return subject === text ? 'ambiguous' : 'descriptive';
  }
  return 'ordinary';
}

// A small misspelling can still be a title. This is only a veto on promotion,
// never an edit to the query. Compare code points, including a transposition.
function titleMatch(query: string, value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 1024) return false;
  const title = fold(value).replace(/ (?:18|19|20)[0-9]{2}$/u, '');
  if (title === query) return true;
  if (Math.abs(query.length - title.length) > 2) return false;
  const a = Array.from(query);
  const b = Array.from(title);
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1)
    return false;
  let i = 0;
  while (a[i] === b[i]) i++;
  if (a.length !== b.length)
    return (
      a.slice(i + Number(a.length > b.length)).join('') ===
      b.slice(i + Number(b.length > a.length)).join('')
    );
  return (
    a.slice(i + 1).join('') === b.slice(i + 1).join('') ||
    (a[i] === b[i + 1] &&
      a[i + 1] === b[i] &&
      a.slice(i + 2).join('') === b.slice(i + 2).join(''))
  );
}

function matchesProvider(query: string, item: MetaPreview) {
  if (item.collection) return false;
  if (
    [
      item.name,
      item.originalTitle,
      item.original_title,
      item.original_name,
      item.title,
    ].some((name) => titleMatch(query, name))
  )
    return true;
  return [item.alternativeTitles, item.aliases, item.translations].some(
    (list) =>
      Array.isArray(list) &&
      list.some((alias) =>
        titleMatch(
          query,
          typeof alias === 'string' ? alias : (alias?.title ?? alias?.name)
        )
      )
  );
}

function modelIntent(pages: MetaPreview[][]): SearchIntent | undefined {
  let intent: SearchIntent | undefined;
  for (const page of pages) {
    for (const item of page) {
      const hint = item.searchIntent;
      if (
        item.collection ||
        (hint !== 'ordinary' && hint !== 'ambiguous' && hint !== 'descriptive')
      )
        continue;
      if (intent && hint !== intent) return 'ordinary';
      intent = hint;
    }
  }
  return intent;
}

// Model hints require independent evidence of a request. Length on its own
// would let an overconfident model displace many multi-word film titles.
// A question about a quoted subject can carry a grounded cue outside
// the local vocabulary. Punctuation alone is common in actual film titles.
function supportsHint(literal: string, query: string) {
  const compact =
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
  if (
    query.split(' ').length < 5 &&
    !(compact.test(query) && Array.from(query).length >= 10)
  )
    return false;
  const medium =
    /(?:^| )(?:movies?|films?|series|shows|peliculas?|filmes?|filmu|filmy|filma|filmi|filmen|filmer|filamu|filmek|filmovi|фильмы?|фільми|افلام|فيلم|فیلم|סרטים|phim|filem|फ़?िल्में|영화)(?: |$)/u.test(
      query
    ) || /(?:映画|电影|電影|หนัง|ภาพยนตร์)/u.test(query);
  const request =
    (leadIn.test(query) && !/^i want (?!to watch )/u.test(query)) ||
    /(?:^| )(?:recommend|suggest|recommendations|looking for|recommande|regarder|recomendar|recomienda|recomiendas|assistir|consiglia|empfehlen|schauen|aanraden|порекомендуй|посмотреть|подскажите|اقترح|اقتراح|شاهد|추천|추천해|दिखाओ|kutazama|pendekeza|ninatafuta|rekomendasikan|tonton|izlemek|oner|polec|odporuc|odporucte|eisiau)(?: |$)/u.test(
      query
    ) ||
    /(?:おすすめ|探して|教えて|推荐|推薦|想看|แนะนำ|อยากดู)/u.test(query);
  const question = /[?؟፧]$/u.test(literal);
  return (
    request &&
    (medium ||
      (question && /["“«「『《][^"”»」』》]+["”»」』》]/u.test(literal)))
  );
}

// The model can identify constructions not in the local grammar, in any
// locale. It cannot turn a short token, a category, or a matched title into a
// high-confidence request. Unrecognized queries default to title-first.
export function classifySearchIntent(
  term: string,
  ordinary: MetaPreview[][] = [],
  ai: MetaPreview[][] = []
): SearchIntent {
  if (term.length > 512 || directTitleId(term)) return 'ordinary';
  const literal = term.trim().normalize('NFKC');
  if (
    /^[\p{Quotation_Mark}《〈].+[\p{Quotation_Mark}》〉]$/u.test(literal) ||
    /(?:^|[^\p{N}])\p{Nd}{4}(?:$|[^\p{N}])/u.test(literal)
  )
    return 'ordinary';
  const query = fold(literal);
  if (!query) return 'ordinary';
  const hint = modelIntent(ai);
  if (hint === 'ordinary') return 'ordinary';
  let intent = localIntent(query);
  if (intent === 'ordinary' && hint && supportsHint(literal, query)) {
    intent = hint;
  }
  if (
    intent === 'ordinary' ||
    [...ordinary, ...ai].some((page) =>
      page.some((item) => matchesProvider(query, item))
    )
  )
    return 'ordinary';
  return hint === 'ambiguous' ? 'ambiguous' : intent;
}

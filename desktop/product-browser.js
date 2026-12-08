'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { restrictNavigation, webUrl, withDeadline } = require('./live-browser');

// Runs in the product renderer and returns visible product fields.
function readProductPage(allowBodyFallback = false) {
  const url = new URL(location.href);
  const challengeHost = /(?:^|\.)(?:login|passport|sec|bixi|punish|verify|captcha)\./i;
  const challengePath = /(?:^|\/)(?:(?:login|signin|passport)(?:[\/._-]|$)|punish|bixi|verif(?:y|ication)|captcha|challenge)/i;
  if (challengeHost.test(url.hostname) || challengePath.test(url.pathname) || url.searchParams.has('x5secdata')) {
    return { reason: 'login_or_verification' };
  }

  const noise = [
    'nav', 'footer', 'body > header', '[role="navigation"]', '[role="banner"]',
    '#site-nav', '#J_SiteNav', '#J_SiteFooter', '#shortcut', '#search', '#J_Search',
    '[class*="recommend" i]', '[id*="recommend" i]', '[class*="guessLike" i]',
    '[class*="relatedProduct" i]', '[class*="shop-header" i]', '[class*="footer" i]',
  ].join(',');
  const recommendation = /^(猜你喜欢|看了又看|看过又看|相关推荐|为你推荐|店铺推荐|相似商品|热门推荐|购买了此商品的用户还购买了)/;
  const uiLine = /^(?:加入购物车|立即购买|客服|收藏|分享|展开更多|商品详情|宝贝详情|宝贝参数|规格与包装)$/;
  const normalize = (text) => (text || '').replace(/\s+/g, ' ').trim();
  const visible = (element) => element.getClientRects().length && element.checkVisibility({
    checkOpacity: true, checkVisibilityCSS: true,
  });

  function cleanText(element, limit) {
    const lines = new Set();
    let size = 0;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) {
          return normalize(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        }
        if (node.matches('script,style,noscript,template,svg,' + noise)) return NodeFilter.FILTER_REJECT;
        // display:contents has no box but may contain visible product fields.
        if (!visible(node) && getComputedStyle(node).display !== 'contents') return NodeFilter.FILTER_REJECT;
        const heading = node.matches('section,article,div') &&
          node.querySelector(':scope > :is(h2,h3,h4)');
        return heading && recommendation.test(normalize(heading.textContent))
          ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      },
    });
    for (let node = walker.nextNode(); node && size < limit; node = walker.nextNode()) {
      const line = normalize(node.nodeValue);
      if (recommendation.test(line) || uiLine.test(line) || lines.has(line)) continue;
      lines.add(line);
      size += line.length + 1;
    }
    return [...lines].join('\n').slice(0, limit);
  }

  function collect(selectors, limit, matches = () => true) {
    const hits = new Set();
    let size = 0;
    for (const selector of selectors) {
      for (const element of document.querySelectorAll(selector)) {
        if (!visible(element) || element.closest(noise)) continue;
        const value = cleanText(element, limit);
        if (!value || !matches(value) || hits.has(value)) continue;
        hits.add(value);
        size += value.length + 1;
        if (size >= limit) return [...hits].join('\n').slice(0, limit);
      }
    }
    return [...hits].join('\n');
  }

  const meta = (key) => normalize(document.querySelector('meta[property="' + key + '"]')?.content);
  const pageTitle = normalize(document.title);
  const titleSelectors = [
    '[itemprop="name"]', '#J_Title h1,#J_Title h3,.tb-detail-hd h1',
    '.sku-name,.od-offer-title,[class*="MainTitle" i],[class*="ItemTitle" i],[class*="product-title" i]',
    '[class*="productTitle" i],[class*="goods-title" i],[class*="productName" i],[class*="goodsName" i]',
  ];
  const visibleTitle = (selectors) => {
    for (const selector of selectors) {
      const titleElement = [...document.querySelectorAll(selector)].find((element) =>
        visible(element) && !element.closest(noise) && normalize(element.innerText));
      if (titleElement) return normalize(titleElement.innerText);
    }
    return '';
  };
  const productTitle = visibleTitle(titleSelectors);
  const title = (productTitle || meta('og:title') || visibleTitle(['main h1', 'h1']) ||
    pageTitle.replace(/\s*[-|–]\s*(?:淘宝网?|天猫|京东|1688|抖音商城).*$/, '')).slice(0, 400);
  const prices = collect([
    '[itemprop="price"],.p-price,#J_StrPrice,.tm-price',
    '[class*="price" i]:not([class*="price-label" i])',
  ], 500, (value) => /[¥￥]\s*\d|(?:^|\n)\d[\d,.]*(?:\s*元)?(?:\n|$)|\d[\d,.]*\s*元/.test(value)) ||
    meta('product:price:amount');
  const specs = collect([
    '#J_isku,#J_iskuPopup,#choose-attrs,[class*="skuItem" i],[class*="saleProp" i]',
    '[class*="sku-list" i],[class*="skuWrapper" i],[class*="skuSelector" i]',
    '[class*="size-chart" i],[class*="sizeChart" i],[class*="specification" i]',
    '[class*="sku" i]:not(.sku-name):not([class*="title" i])',
  ], 1700);
  const attributes = collect([
    '#attributes,.attributes-list,.parameter2,.od-pc-detail-attributes',
    '#detail .Ptable,[class*="attribute" i],[class*="attrs" i],[class*="parameter" i],[class*="param" i],[class*="product-prop" i]',
  ], 2600);
  const detail = collect([
    '[itemprop="description"]','#J_DivItemDesc,#description,#detail,#detailContent',
    '[class*="productDetail" i],[class*="goodsDetail" i],[class*="detail-description" i]',
  ], 2400);
  const main = detail || collect(['main', '[role="main"]'], 2400);
  const bodyIntro = normalize((document.body?.innerText || '').slice(0, 4000));
  const challengeWords = /安全验证|访问验证|滑动(?:滑块|完成验证)|拖动滑块|请完成(?:安全)?验证|访问过于频繁|人机验证|Verify (?:that )?you are human|security (?:check|verification)|captcha/i;
  const loginWords = /扫码登录|密码登录|手机验证码登录|请先登录|登录后(?:查看|继续)|淘宝登录|账号登录|请登录|欢迎登录|sign in to (?:continue|view)|log in to (?:continue|view)/i;
  const productHeading = title && !/^(?:登录|首页|商品详情|商品页面|安全验证|异常访问|请登录|Sign In|Log In)$/i.test(title);
  const hasInfo = prices || specs || attributes || detail.length >= 24 ||
    (main.length >= 32 && /材质|产品参数|商品规格|规格与包装|商品描述|[¥￥]\s*\d/.test(main));
  const hasProduct = productHeading && hasInfo;
  const gateFrames = [...document.querySelectorAll('iframe[src]')].filter((frame) =>
    visible(frame) && frame.clientWidth >= 80 && frame.clientHeight >= 50);
  const challengeFrame = gateFrames.some((frame) => /captcha|verify|bixi|punish/i.test(frame.src));
  const challengeDialog = [...document.querySelectorAll('dialog[open],[role="dialog"],[class*="captcha" i]')]
    .some((element) => visible(element) && challengeWords.test(element.innerText));
  if (challengeFrame || challengeDialog || (!hasProduct && challengeWords.test(pageTitle + ' ' + bodyIntro))) {
    return { reason: 'verification' };
  }
  const passwordForm = [...document.querySelectorAll('input[type="password"]')].some(visible);
  const loginFrame = gateFrames.some((frame) => /(?:[/.])(?:login|passport)[/._-]/i.test(frame.src));
  if ((!hasProduct && (loginWords.test(pageTitle + ' ' + bodyIntro) || passwordForm || loginFrame)) ||
      (!productTitle && loginWords.test(pageTitle))) {
    return { reason: 'login' };
  }
  if (!hasProduct) {
    if (allowBodyFallback && document.body) {
      const fallback = cleanText(document.body, 3200);
      if (fallback.length >= 24) {
        return { title: title || pageTitle.slice(0, 400) || '商品详情页', text: '页面正文：\n' + fallback, url: url.href };
      }
    }
    return { reason: 'no_product_content' };
  }

  const text = [
    ['价格', prices], ['规格 / 尺码 / SKU', specs], ['商品参数', attributes], ['详情', main],
  ].filter(([, content]) => content).map(([label, content]) => label + '：\n' + content).join('\n\n');
  return { title, text, url: url.href };
}

class ProductBrowser {
  constructor(contents, userAgent) {
    this.contents = contents;
    contents.setUserAgent(userAgent);
    contents.setAudioMuted(true);
    restrictNavigation(contents, webUrl);
    contents.setWindowOpenHandler(({ url }) => {
      const target = webUrl(url);
      if (target) void contents.loadURL(target).catch(() => {});
      return { action: 'deny' };
    });
  }

  async load(url) {
    const { contents } = this;
    let onReady;
    const ready = new Promise((resolve) => {
      onReady = resolve;
      contents.once('dom-ready', onReady);
    });
    try {
      const loaded = contents.loadURL(url).catch((error) => {
        // A redirect that replaces the provisional load can still finish in this view.
        if (error.code === 'ERR_ABORTED' || error.errno === -3) return ready;
        throw error;
      });
      await withDeadline(Promise.race([ready, loaded]), 20000, '商品页尚未加载完成');
    } finally {
      contents.removeListener('dom-ready', onReady);
    }
  }

  needsLogin(reason) {
    return { needs_login: true, current_url: this.contents.getURL(), reason };
  }

  async readCurrent(attempts = 1, { allowBodyFallback = false } = {}) {
    const { contents } = this;
    let reason = 'no_product_content';
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt) await delay(500);
      const url = webUrl(contents.getURL());
      if (!url) return this.needsLogin(reason);
      const result = await withDeadline(
        contents.executeJavaScript(`(${readProductPage.toString()})(${Boolean(allowBodyFallback)})`),
        3000, '读取商品页面超时',
      ).catch(() => null);
      if (!result || webUrl(contents.getURL()) !== url) continue;
      if (result.text && result.url === url) return result;
      reason = result.reason || reason;
      if (reason !== 'no_product_content') break;
    }
    return this.needsLogin(reason);
  }

  async extractProduct(url) {
    try {
      await this.load(url);
    } catch {
      return this.needsLogin('page_unavailable');
    }
    await delay(350);
    return this.readCurrent(6);
  }
}

module.exports = { ProductBrowser };

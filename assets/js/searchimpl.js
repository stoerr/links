// Link database UI: semantic search, category view and "all links" list.
// The current view lives in the URL (?q=, ?category=, ?all=1), so the browser
// back/forward buttons move between UI states.

const TOP_N = 10;
const markdownConverter = new showdown.Converter();

let links = [];
let linksByPath = new Map();
let embeddings = [];          // {id, vec: Float32Array, norm}
let categories = [];
const searchCache = new Map(); // query -> ranked links, so going back to a search needs no API call
let renderSeq = 0;             // lets slow renders notice they are stale

const $ = id => document.getElementById(id);

const dataReady = loadData();

async function loadData() {
    const v = Math.floor(Date.now() / 86400000); // daily cache-buster
    const [linksRes, embRes] = await Promise.all([
        fetch(`/db/links.json?nocache=${v}`),
        fetch(`/db/embeddings.json?nocache=${v}`)
    ]);
    if (!linksRes.ok || !embRes.ok) throw new Error('could not load the link database');
    links = await linksRes.json();
    const rawEmbeddings = await embRes.json();

    linksByPath = new Map(links.map(link => [link.filepath, link]));
    embeddings = rawEmbeddings.map(e => {
        const vec = decodeBase64(e.embedding.encoded);
        return {id: e.id, vec, norm: vecNorm(vec)};
    });
    categories = [...new Set(links.flatMap(link => link.category))].sort();
    renderCategoryLinks();
}

// ---- routing: URL <-> view state -------------------------------------------

function currentRoute() {
    const params = new URLSearchParams(location.search);
    if (params.has('q')) {
        const q = params.get('q').trim();
        if (q) return {view: 'search', q};
    } else if (params.has('category')) {
        return {view: 'category', category: params.get('category')};
    } else if (params.has('all')) {
        return {view: 'all'};
    }
    return {view: 'home'};
}

function routeUrl(route) {
    const params = new URLSearchParams();
    if (route.view === 'search') params.set('q', route.q);
    if (route.view === 'category') params.set('category', route.category);
    if (route.view === 'all') params.set('all', '1');
    const qs = params.toString();
    return location.pathname + (qs ? `?${qs}` : '');
}

function navigate(route) {
    const url = routeUrl(route);
    if (url !== location.pathname + location.search) {
        // remember the scroll position of the state we are leaving
        history.replaceState({scrollY: window.scrollY}, '');
        history.pushState({scrollY: 0}, '', url);
    }
    return render(route, {scrollToResults: true});
}

window.addEventListener('popstate', event => {
    render(currentRoute(), {restoreScrollY: event.state ? event.state.scrollY : null});
});

if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

// ---- rendering ----------------------------------------------------------------

async function render(route, {scrollToResults = false, restoreScrollY = null} = {}) {
    const seq = ++renderSeq;
    const isCurrent = () => seq === renderSeq;
    const heading = $('results-heading');
    const container = $('links');
    container.innerHTML = '';
    setStatus('');
    $('search').value = route.view === 'search' ? route.q : '';

    try {
        await dataReady;
        let list = null;
        let title = '';
        switch (route.view) {
            case 'search':
                title = `Search: "${route.q}"`;
                setStatus('Searching…');
                list = await runSearch(route.q);
                if (!isCurrent()) return;
                setStatus(list ? '' : 'No search performed: no OpenAI API key was entered.');
                break;
            case 'category':
                title = `#${route.category}`;
                list = links.filter(link => link.category.includes(route.category));
                break;
            case 'all':
                title = `All links (${links.length})`;
                list = sortByDate(links);
                break;
        }
        if (!isCurrent()) return;
        heading.textContent = title;
        if (list) {
            container.innerHTML = route.view === 'all'
                ? linkListHtml(list)
                : list.map(linkCardHtml).join('');
        }
    } catch (e) {
        if (isCurrent()) setStatus(`Error: ${e.message}`);
    }

    if (!isCurrent()) return;
    if (restoreScrollY !== null) window.scrollTo(0, restoreScrollY);
    else if (scrollToResults && route.view !== 'home') heading.scrollIntoView();
}

function setStatus(text) {
    $('status').textContent = text;
}

function renderCategoryLinks() {
    const box = $('categories');
    const all = `<a href="${esc(routeUrl({view: 'all'}))}" data-all="1">All links</a> (${links.length})`;
    const cats = categories.map(cat =>
        `<a href="${esc(routeUrl({view: 'category', category: cat}))}" class="category-link" data-category="${esc(cat)}">#${esc(cat)}</a>`
    ).join(' ');
    box.innerHTML = `<p>${all}</p><p>${cats}</p>`;
}

function linkCardHtml(link) {
    const date = linkDate(link);
    const summary = link.description || link.title;
    const body = link.text.replace(/^# .*\n?/, ''); // the title is already in the heading
    return `
        <div class="linkDisplay">
            <h2><a href="${linkDescriptionHref(link)}">${esc(link.title)}</a>
                <a href="${esc(link.url)}" target="_blank" rel="noopener">[&#8599;]</a></h2>
            <p>${categoryLinksHtml(link)}${date ? ` - ${esc(date)}` : ''}</p>
            <details>
                <summary>${esc(summary)}</summary>
                <div>${markdownHtml(body)}</div>
            </details>
        </div>`;
}

function linkListHtml(list) {
    const items = list.map(link => `
        <li><span class="date">${esc(linkDate(link))}</span>
            <a href="${linkDescriptionHref(link)}">${esc(link.title)}</a>
            <a href="${esc(link.url)}" target="_blank" rel="noopener">[&#8599;]</a>
            <span class="cats">${categoryLinksHtml(link)}</span></li>`).join('');
    return `<ul class="link-list">${items}</ul>`;
}

function categoryLinksHtml(link) {
    return link.category.map(cat =>
        `<a href="${esc(routeUrl({view: 'category', category: cat}))}" class="category-link" data-category="${esc(cat)}">#${esc(cat)}</a>`
    ).join(', ');
}

function linkDescriptionHref(link) {
    return esc('/' + link.filepath.replace(/\.md$/, '.html'));
}

// Rendered markdown comes from the link files, so it is sanitized before insertion:
// only a small set of tags and safe attributes survive. External links open in a new tab, internal ones in the same window.
const ALLOWED_TAGS = new Set(['A', 'P', 'BR', 'STRONG', 'B', 'EM', 'I', 'CODE', 'PRE', 'UL', 'OL', 'LI',
    'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'SPAN', 'DIV']);
const ALLOWED_ATTRS = new Set(['href', 'title', 'class']);

function markdownHtml(md) {
    const doc = new DOMParser().parseFromString(markdownConverter.makeHtml(md), 'text/html');
    sanitizeNode(doc.body);
    return doc.body.innerHTML;
}

function sanitizeNode(node) {
    for (const child of [...node.children]) {
        if (!ALLOWED_TAGS.has(child.tagName)) {
            child.replaceWith(...child.childNodes); // keep the text, drop the element
            continue;
        }
        for (const attr of [...child.attributes]) {
            const name = attr.name.toLowerCase();
            const safeHref = name === 'href' && /^(https?:|mailto:|\/|#)/i.test(attr.value.trim());
            if (!ALLOWED_ATTRS.has(name) || (name === 'href' && !safeHref)) child.removeAttribute(attr.name);
        }
        if (child.tagName === 'A' && child.hasAttribute('href')) {
            let external = false;
            try { external = new URL(child.getAttribute('href'), location.href).origin !== location.origin; } catch (e) { external = true; }
            if (external) {
                child.setAttribute('target', '_blank');
                child.setAttribute('rel', 'noopener');
            }
        }
        sanitizeNode(child);
    }
}

// ---- navigation clicks: category and "all links" links stay in the app ----------

document.addEventListener('click', event => {
    const a = event.target.closest('a[data-category], a[data-all]');
    if (!a || event.defaultPrevented || event.button !== 0 ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; // modifiers: native new tab
    event.preventDefault();
    navigate(a.hasAttribute('data-all') ? {view: 'all'} : {view: 'category', category: a.dataset.category});
});

// ---- search ----------------------------------------------------------------------

$('searchButton').addEventListener('click', triggerSearch);
$('search').addEventListener('keydown', event => {
    if (event.key === 'Enter') triggerSearch();
});

function triggerSearch() {
    const q = $('search').value.trim();
    navigate(q ? {view: 'search', q} : {view: 'home'});
}

async function runSearch(query) {
    if (!searchCache.has(query)) {
        const queryVec = await getQueryEmbedding(query);
        if (!queryVec) return null; // no API key given
        searchCache.set(query, rankByCosine(queryVec).slice(0, TOP_N));
    }
    return searchCache.get(query);
}

function rankByCosine(queryVec) {
    const queryNorm = vecNorm(queryVec);
    return embeddings
        .map(e => ({link: linksByPath.get(e.id), score: dot(queryVec, e.vec) / (queryNorm * e.norm)}))
        .filter(r => r.link)
        .sort((a, b) => b.score - a.score)
        .map(r => r.link);
}

async function getQueryEmbedding(query) {
    let apiKey = localStorage.getItem('openai_api_key');
    if (!apiKey || !apiKey.startsWith('sk-')) {
        apiKey = prompt('The search is AI / RAG based. Since this is serverless, that needs an OpenAI API key:');
        if (!apiKey) return null;
        localStorage.setItem('openai_api_key', apiKey);
    }

    const response = await fetch('https://api.openai.com/v1/embeddings', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
        },
        // CAUTION: model has to be consistent with bin/llmupdatedb.sh
        body: JSON.stringify({
            input: query,
            model: 'text-embedding-3-large',
            encoding_format: 'base64'
        })
    });
    if (!response.ok) {
        if (response.status === 401) localStorage.removeItem('openai_api_key'); // wrong key: ask again next time
        throw new Error(`OpenAI API returned HTTP ${response.status}`);
    }
    const data = await response.json();
    return decodeBase64(data.data[0].embedding);
}

// ---- helpers ------------------------------------------------------------------------

function decodeBase64(base64) {
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    return new Float32Array(bytes.buffer);
}

function dot(a, b) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
    return sum;
}

function vecNorm(v) {
    return Math.sqrt(dot(v, v));
}

function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, c =>
        ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]);
}

function linkDate(link) {
    if (link.date) return link.date;
    // fall back to the date in the path, e.g. "2024/02-11/name.md" -> "2024-02-11"
    const m = link.filepath.match(/(\d{4})\/(\d{2})-(\d{2})/);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

function sortByDate(list) {
    return list.slice().sort((a, b) =>
        linkDate(b).localeCompare(linkDate(a)) || a.title.localeCompare(b.title));
}

// initial view, e.g. after a reload or when the URL was shared
render(currentRoute());

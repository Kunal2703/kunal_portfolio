import { asset, type LocalPost } from './types'

const img = asset('mysql-opensearch-cdc')

const html = `
<p>The store sells from a catalogue of about 380,000 products, and the storefront search reads OpenSearch directly. Price, stock and attribute filters all come from the index, so a stale index means shoppers see the wrong price.</p>

<p>Edits made in wp-admin were fine: ElasticPress pushes them on save. The trouble was everything that didn't go through WordPress. This post walks through the pipeline we built to catch every change, why each piece is there, and what broke along the way. Products went live on 30 October and orders on 5 November.</p>

<table>
  <thead><tr><th>Products indexed</th><th>Orders indexed</th><th>Queries on the primary</th><th>Drain rate in a burst</th><th>Replica lag</th></tr></thead>
  <tbody><tr><td>350k, matched field by field</td><td>28k, in a separate locked-down index</td><td>0</td><td>≈4,600 documents/min</td><td>0–3 s</td></tr></tbody>
</table>

<figure>
  <img src="${img('architecture.svg')}" alt="Google Cloud region us-east4: shoppers, admins and the supplier feed write to Cloud SQL, which replicates to a MySQL replica StatefulSet in a GKE cluster. In the cdc namespace Maxwell reads the replica binlog into Kafka, and a consumer upserts queue rows on the replica. In the store namespace a wp-cron pod claims rows, reads product data from the replica with ElasticPress and sends _bulk requests to Amazon OpenSearch Service in AWS region us-east-1, which holds a post index and an orders index." />
  <figcaption>Figure 1. The architecture. Everything except the search domain runs in one GCP region; the domain sits in AWS in the same metro. The dashed blue edge (8) is the only place the pipeline reads store data, and it reads the replica. Icons: official Google Cloud, AWS Architecture and Kubernetes icon sets.</figcaption>
</figure>

<p>Follow one change through the numbered steps:</p>
<ol>
  <li>Shoppers, admins and the supplier feed write to the Cloud SQL primary.</li>
  <li>Cloud SQL replicates the change to a MySQL replica running as a StatefulSet in GKE, usually 0–3 seconds later.</li>
  <li>Maxwell, a single-replica Deployment in the <code>cdc</code> namespace, tails the replica's binlog.</li>
  <li>Each changed row becomes a JSON event on a Kafka topic.</li>
  <li>The consumer reads the topic and works out which product or order each row belongs to.</li>
  <li>It upserts one queue row per object into the <code>es_cdc</code> database on the replica.</li>
  <li>The <code>es-indexer</code> container in the wp-cron pod claims 50 queue rows under a lease.</li>
  <li>Stock ElasticPress reads the product rows from the replica, never the primary.</li>
  <li>Documents go to Amazon OpenSearch Service in one <code>_bulk</code> request, over an IP allowlist with a scoped user.</li>
</ol>

<h2>Where search went stale</h2>

<p>The catalogue is fed by supplier imports that run every morning. The import tool writes posts, meta and terms with raw bulk SQL, because that is the only way to move tens of thousands of rows an hour. Raw SQL skips WordPress hooks, so ElasticPress never hears about the change.</p>

<p>A catch-up sync ran at the end of each supplier. On the day I measured, one supplier imported from 09:08 to 11:31 UTC, so its price and stock changes were invisible to search for about two and a half hours. The steps were chained with <code>&amp;&amp;</code>, so if any step failed the index stayed stale until the next full rebuild.</p>

<p>The fix needed to see every committed write, whoever made it, without adding load to the database the shop runs on.</p>

<h2>Seven ways to sync, and why CDC</h2>

<p>The deciding question was simple: <strong>does it catch a raw-SQL write without loading the live database?</strong> The diagram shows the difference that rules out the most common answer.</p>

<figure>
  <img src="${img('hooks-vs-cdc.svg')}" alt="Option A, index on save: an admin save goes through a WordPress request that indexes inline, but the supplier feed writes raw SQL straight to the primary, so no hook fires and the change is missed. Option B, binlog CDC: both writers hit the primary, the replica binlog records every change, and it flows to the queue and OpenSearch." />
  <figcaption>Figure 2. Hooks only see writes that go through WordPress. The supplier feed writes straight to the database, so no hook fires. The binlog records every committed change, whoever made it.</figcaption>
</figure>

<table>
  <thead><tr><th>Approach</th><th>Catches raw SQL</th><th>Cost to the live DB</th><th>Verdict</th></tr></thead>
  <tbody>
    <tr><td>ElasticPress save hooks (what we had)</td><td>No</td><td>Runs inside web requests</td><td>Keeps working for admin edits, can't see imports</td></tr>
    <tr><td>Push during the import, chunk by chunk</td><td>Imports only</td><td>Moderate</td><td>Needs changes in the client's import code</td></tr>
    <tr><td>Outbox table written by every write path</td><td>Only if every writer remembers</td><td>Low</td><td>One forgotten writer and you're stale again</td></tr>
    <tr><td>MySQL triggers into an outbox</td><td>Yes</td><td>Extra writes during bulk imports, on the prod DB</td><td>Rejected: changes the client database</td></tr>
    <tr><td>Poll <code>post_modified &gt; last_run</code></td><td>Misses meta-only changes</td><td>Repeated scans</td><td>Rejected: price and stock live in meta</td></tr>
    <tr><td>Nightly full reindex</td><td>Eventually</td><td>Heavy</td><td>Rejected: not real time</td></tr>
    <tr><td><strong>Binlog CDC + queue + stock ElasticPress, on a replica</strong></td><td><strong>Yes</strong></td><td><strong>None</strong></td><td><strong>Chosen</strong></td></tr>
  </tbody>
</table>

<p>Two managed options looked tempting and didn't fit. <strong>AWS DMS</strong> copies each table into its own index, but a search document combines a post, its meta and its terms. <strong>OpenSearch Ingestion</strong> reads from RDS and Aurora only, and this database is Cloud SQL on GCP. There was also a Debezium image with a Confluent Elasticsearch sink in the repo from an earlier experiment. That sink writes raw rows, which brings us to the rule that shaped everything else.</p>

<h2>The one rule: send IDs, not documents</h2>

<p>A search document isn't a copy of a MySQL row. ElasticPress builds each one from the post, all of its meta, its terms, WooCommerce fields and the theme's filters, producing fields like <code>meta._price.double</code> and <code>terms.pa_shape</code>. The storefront queries exactly that shape.</p>

<p>If the CDC side builds documents from binlog rows, you are maintaining a second copy of ElasticPress, and every difference silently breaks search. So the pipeline only works out <em>which</em> object changed. ElasticPress reads the current state and builds the document the same way it always has.</p>

<blockquote><strong>This also makes the pipeline idempotent.</strong> An event that arrives twice or out of order doesn't matter, because the worker never uses the event's data. It reads the latest row every time.</blockquote>

<h2>Why the replica is enough</h2>

<p>The store already had an analytics replica: a MySQL 8.4 StatefulSet in GKE that replicates from the Cloud SQL primary. Its binlog is on, with <code>log_replica_updates</code>, so the replica writes every change it applies into its own binlog. Maxwell reads that binlog, and the worker reads product data from the same replica.</p>

<p>The obvious worry is staleness: what if the worker reads the replica before the change has arrived? It can't happen. The event only exists because the replica already applied the change.</p>

<figure>
  <img src="${img('event-order.svg')}" style="max-width: 860px; margin-inline: auto" alt="Timeline with three lanes. A price change commits on the primary, the replica applies it and writes it to its own binlog, Maxwell sees the event, the object is queued, and the drain reads the replica, where the row is already there." />
  <figcaption>Figure 3. The trigger can't outrun the data. Maxwell reads the replica's own binlog, so by the time a product is queued, the replica holds the row that changed.</figcaption>
</figure>

<p>The first version still read products from the primary, and the rebuild visibly loaded it. On 30 October we moved everything to the replica: product reads, the queue, the locks and the pause flag. The replica isn't <code>read_only</code>, so the queue lives in a small database of its own, <code>es_cdc</code>, next to Maxwell's bookkeeping database. Since then the pipeline has sent zero queries to the primary.</p>

<h2>Build it, stage by stage</h2>

<p>Each stage has a diagram of what it does, the reason it exists, and the config or code that matters. Code is trimmed to the important lines.</p>

<h3>1. Check the binlog, then point everything at the replica</h3>

<p>Maxwell needs row-based logging with full row images. Check before you build anything; every value here was already set.</p>

<pre><code>SELECT @@log_bin, @@binlog_format, @@binlog_row_image,
       @@gtid_mode, @@log_replica_updates, @@binlog_expire_logs_seconds;

-- 1 | ROW | FULL | ON | 1 | 86400
-- 86400 = one day. If Maxwell is down longer than that, you rebuild the index from scratch.</code></pre>

<figure>
  <img src="${img('replica-only.svg')}" style="max-width: 860px; margin-inline: auto" alt="Store writes go to the Cloud SQL primary, which replicates asynchronously to the analytics replica in GKE. The CDC components read only from the replica; a crossed-out dashed line shows they never connect to the primary." />
  <figcaption>Figure 4. The CDC side has exactly one connection to store data, and it goes to the replica.</figcaption>
</figure>

<h3>2. Capture: Maxwell reads the binlog into Kafka</h3>

<p>Maxwell tails the binlog and publishes one JSON event per changed row. Kafka (single broker, KRaft, seven-day retention) holds the events, so if anything downstream stops, it resumes from where it stopped instead of losing changes.</p>

<figure>
  <img src="${img('capture.svg')}" alt="The replica, with binlog_format ROW, feeds a binlog of row changes: a wp_posts update, a wp_postmeta insert for _price, an order item insert. Maxwell turns each into one JSON event and publishes it to Kafka, which is durable and replayable." />
  <figcaption>Figure 5. The binlog is the database's own change record. Nothing can change a row without it showing up here.</figcaption>
</figure>

<pre><code># maxwell config (trimmed)
# read from the replica; keep bookkeeping there too
host=&lt;replica service&gt;
schema_database=maxwell_cdc
producer=kafka
kafka_topic=cdc.&lt;store&gt;

# the default is true: a Kafka error would drop the event silently
ignore_producer_error=false

# only the tables that affect a search document
filter=exclude: *.*, include: wordpress.wp_posts, include: wordpress.wp_postmeta,\\
  include: wordpress.wp_term_relationships, include: wordpress.wp_term_taxonomy,\\
  include: wordpress.wp_wc_product_meta_lookup   # + the order tables</code></pre>

<p>Run exactly one Maxwell pod with the <code>Recreate</code> strategy. Two readers on the same binlog position means duplicate events at best. Filtering matters too: options, sessions, transients and Action Scheduler rows would otherwise be millions of useless events a day.</p>

<h3>3. Filter, map and dedupe: the consumer</h3>

<p>A binlog event is one row: a <code>wp_postmeta</code> row for <code>_price</code>, a term link, an order item. Search needs whole objects. The consumer maps each row to the object it belongs to, drops anything untracked, and upserts one queue row per object.</p>

<figure>
  <img src="${img('dedupe.svg')}" alt="Three row events for product 101 (a wp_posts update and two wp_postmeta changes) flow into the consumer, which maps rows to objects and upserts a single queue row: post 101, seq 3. A wp_options cron update is not tracked and is skipped." />
  <figcaption>Figure 6. Ten edits to product 101 become one queue row. The document is built once, from the latest data.</figcaption>
</figure>

<pre><code>def to_objects(ev):
    t, row = ev["table"], ev["data"]
    if t == "wp_posts" and row["post_type"] in POST_TYPES:
        return [("post", row["ID"])]
    if t == "wp_postmeta" and row["meta_key"] in META_ALLOWLIST:
        return [("post", row["post_id"])]
    if t == "wp_term_relationships":
        return [("post", row["object_id"])]
    if t == "wp_term_taxonomy":
        if only_changed(ev, "count"):   # every order bumps term counts
            return []
        return [("term", row["term_taxonomy_id"])]   # fanned out later, page by page
    return []

for msg in kafka:
    batch += to_objects(json.loads(msg.value()))
    if flush_due():
        upsert(dedupe(batch)); db.commit()
        kafka.commit(asynchronous=False)   # offset only after the queue row is durable</code></pre>

<p>Committing the Kafka offset after the database commit gives at-least-once delivery, and the ID-only rule makes repeats harmless. Variations map to their parent product. A renamed term becomes a single <code>term</code> row that the worker fans out to every product carrying it.</p>

<h3>4. The queue: nothing lost, nothing processed twice at once</h3>

<p>The queue is a plain table in <code>es_cdc</code> on the replica. One unique key per object does the dedupe. The rest of the columns exist for failure handling.</p>

<pre><code>CREATE TABLE es_cdc.index_queue (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  object_type   VARCHAR(20) NOT NULL,        -- post | order | term
  object_id     BIGINT UNSIGNED NOT NULL,
  seq           INT UNSIGNED NOT NULL DEFAULT 1,   -- bumps on every new change
  priority      TINYINT NOT NULL DEFAULT 5,
  first_seen_at DATETIME NOT NULL,
  available_at  DATETIME NOT NULL,           -- backoff and leases move this forward
  attempts      INT NOT NULL DEFAULT 0,
  dead          TINYINT(1) NOT NULL DEFAULT 0,
  fanout_cursor BIGINT UNSIGNED NULL,        -- where a term fan-out got to
  last_error    TEXT,
  UNIQUE KEY one_row_per_object (object_type, object_id)
);

INSERT INTO es_cdc.index_queue (object_type, object_id, first_seen_at, available_at)
VALUES ('post', 101, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  seq = seq + 1,
  fanout_cursor = NULL;   -- attempts and backoff are kept: a new event is not a free retry</code></pre>

<figure>
  <img src="${img('queue-lifecycle.svg')}" alt="Queue row states: Queued, then Claimed by the drain under a lease on 50 rows, then Indexed and removed on _bulk success. On error it moves to Retry wait with attempts plus one and returns to Queued when the backoff passes; if it keeps failing it becomes Dead, kept for inspection. An expired lease sends a claimed row back to Queued, and a new change to a queued row bumps seq." />
  <figcaption>Figure 7. A queue row's life. A drain that dies mid-batch only delays its rows: the lease expires and they are claimed again.</figcaption>
</figure>

<p>Two review findings shaped the upsert. Resetting <code>attempts</code> on every new event meant a product that always failed was retried forever, and not resetting <code>fanout_cursor</code> meant a second rename of the same term resumed the old fan-out halfway through.</p>

<h3>5. Build and index: stock ElasticPress, pointed somewhere else</h3>

<p>The worker runs as an <code>es-indexer</code> container in the existing wp-cron pod. It takes a lock, claims 50 IDs and hands them to the unmodified ElasticPress plugin. A small file loaded with <code>--require</code> points ElasticPress at the CDC cluster, and the container's WordPress connects to the replica with a read-only user and Redis turned off, so it can't touch the live site's object cache.</p>

<figure>
  <img src="${img('worker.svg')}" alt="Inside the wp-cron pod&#x27;s es-indexer container, ep-drain.php takes a batch of 50 IDs from the queue and hands them to the stock ElasticPress plugin, which SELECTs posts, meta and terms from the replica and sends _bulk requests to OpenSearch, into the post and orders indexes. ep-target.php points ElasticPress at the CDC cluster and the replica DB. Below, the store web pods use a separate live search cluster that this pipeline never writes to." />
  <figcaption>Figure 8. The drain, ElasticPress and the replica connection live in one container. The live storefront search isn't involved.</figcaption>
</figure>

<pre><code>// ep-drain.php
while (!paused() &amp;&amp; acquire_lock('search_drain')) {
    $rows = claim_batch(50);              // lease the rows
    $ids  = ids_for($rows);               // term rows fan out to products
    $res  = $indexable-&gt;bulk_index($ids);  // stock ElasticPress builds every doc
    settle($rows, $res);                  // ok: delete · error: backoff · repeated: dead
}

// ep-target.php, loaded only in the es-indexer container
add_filter('ep_host', fn() =&gt; getenv('SEARCH_TARGET_HOST'));
add_filter('ep_index_prefix', fn() =&gt; getenv('SEARCH_TARGET_PREFIX'));
add_filter('ep_elasticsearch_version', fn() =&gt; '7.10');   // AWS OpenSearch speaks ES 7.10</code></pre>

<p>The pause switch is a row in <code>es_cdc</code>, not a WordPress option, because the worker can't write to the replica's WordPress tables. Pausing stops the drain; Kafka and the queue keep collecting changes until it resumes.</p>

<h3>6. Access: one writer per index</h3>

<p>The OpenSearch domain uses fine-grained access control and an IP allowlist, so only the cluster's NAT addresses can reach it. Each index gets its own internal user and role, and the credentials live in Kubernetes Secrets that only the <code>es-indexer</code> container mounts.</p>

<figure>
  <img src="${img('access.svg')}" alt="A post writer user and an orders writer user each map to their own fine-grained access control role. The post writer can write the cdc-&lt;store&gt;-post indexes and the orders writer only the cdc-&lt;store&gt;-orders index. An attempt by the orders writer to write the post index is rejected with 403 Forbidden." />
  <figcaption>Figure 9. We tested this when orders went live: the orders user gets 403 on the post index.</figcaption>
</figure>

<pre><code>PUT _opendistro/_security/api/roles/cdc_&lt;store&gt;_orders
{
  "cluster_permissions": ["cluster_composite_ops"],
  "index_permissions": [{
    "index_patterns": ["cdc-&lt;store&gt;-orders"],
    "allowed_actions": ["indices_all"]
  }]
}</code></pre>

<h2>Adding orders</h2>

<p>Orders reused the whole pipeline. The consumer learned the order tables, and a small mapper, <code>ep-orders.php</code>, turns each order into one document with nested line items, shipping methods, coupons and refunds. Orders hold names and addresses, so they get their own index and writer user, as in figure 9.</p>

<pre><code>{
  "id": 1042, "status": "processing", "currency": "USD",
  "created_at": "2026-11-05T14:02:11Z", "total": "4210.00", "refunded_total": "0.00",
  "line_items": [ { "product_id": 88123, "sku": "…", "quantity": 1, "total": "4100.00" } ],
  "shipping_methods": [ … ], "coupons": [ … ], "refunds": []
}</code></pre>

<p>The first full build indexed 28,000 orders. A teammate then pointed out that <code>_cat/indices</code> showed 118,574 documents. Nothing was duplicated: each nested object is stored as a hidden Lucene document, so <code>_cat/indices</code> counts line items and refunds too. <code>_count</code> on the index is the number to compare with MySQL.</p>

<h2>Proving it matches, read-only</h2>

<p>"The counts match" isn't proof. I wrote a verification script that runs inside the <code>es-indexer</code> container and only reads: mysqli to the replica (it aborts unless <code>@@hostname</code> is the replica pod) and HTTP to OpenSearch. It compares counts per type, finds missing and extra IDs with <code>search_after</code>, then compares fields: modified time, title, price, sale price, stock and SKU for products; status, totals, line-item sums and refunds for orders. Rows changed in the last 15 minutes are reported as in flight, not as mismatches.</p>

<pre><code>replica host .... &lt;store&gt;-analytics-replica-0 (aborts on any other host)
orders    db 28,078   es 28,078   missing 0  extra 0  field mismatches 0
products  db 350,192  es 350,192  missing 0  extra 0  in flight 682
queue     180,497 ready · 0 dead · draining ≈4,600/min</code></pre>

<blockquote><strong>Don't write to production to test a sync.</strong> Touching a product to watch it arrive in the index is tempting and wrong: it changes the shop's data, and the same check can be done by comparing what is already there.</blockquote>

<p>The first run reported 237 product mismatches. They were products imported with a <code>post_modified</code> of <code>0000-00-00 00:00:00</code>, which ElasticPress stores as an empty value. The check now treats a zero date and an empty value as equal.</p>

<h2>The day 180,000 products changed</h2>

<p>On 26 November the queue suddenly held 180,497 rows, all enqueued between 09:42 and 09:45 UTC. Only 3,842 of those products were new. The other 176,859 had an unchanged <code>post_modified</code>: something had rewritten their meta or lookup rows in bulk without touching the post itself.</p>

<p>That is exactly the write that save hooks and <code>post_modified</code> polling can't see. The binlog saw all of it, dedupe collapsed it to one row per product, and the drain worked through it at about 4,600 documents a minute with zero dead rows. The backlog cleared in about 40 minutes without anyone touching it.</p>

<p>A handful of rows showed <em>lease: claimed by a drain that ended before settling it</em>. That's the lifecycle in figure 7 doing its job: the lease ran out, the rows went back to the queue, and the next drain indexed them.</p>

<h2>When the database hit 100%, it wasn't us</h2>

<p>During rollout week the primary's CPU went from 36% to 100% in two minutes. The new pipeline was the obvious suspect. Before touching it, I looked at what the database was actually running: 58 of 60 active queries were the SEO plugin's product-sitemap query, and nearly all sitemap requests came from Meta's crawler network, hundreds of pages in parallel.</p>

<p>The query paged through 379,000 products ordered by <code>post_modified</code>, a column with no index, so every page read and sorted the whole catalogue (4.2 s for one page on an idle replica). The crawler gave up before each response finished, so nothing was cached and the pile-up grew. A Cloudflare rule on sitemap paths fixed it. The CDC worker was using 40 millicores.</p>

<blockquote><strong>Check what the database is doing before blaming the newest change.</strong> <code>SHOW PROCESSLIST</code> and the nginx access log answered this in five minutes.</blockquote>

<h2>Things that will bite you</h2>

<ul>
  <li><strong>Maxwell drops events on Kafka errors by default.</strong> <code>ignore_producer_error</code> defaults to true. Set it to false so a broker problem stops Maxwell instead of losing changes.</li>
  <li><strong>Binlog retention is your recovery window.</strong> One day of binlog means one day of Maxwell downtime before you need a full rebuild. Raise it if disk allows, and alert on Maxwell lag.</li>
  <li><strong>Never run <code>--setup</code> against an index that is serving traffic.</strong> It deletes and recreates the index. A manual run against the live index once left the storefront with zero products for an hour. Build into a new versioned index and flip an alias.</li>
  <li><strong>Term count updates are noise.</strong> Every order changes <code>wp_term_taxonomy.count</code>. If the consumer treats that as a term change, every sale fans out to tens of thousands of products.</li>
  <li><strong>Fan-outs need a cursor.</strong> A popular term touches tens of thousands of products. Page through <code>term_relationships</code> and store the position, so a crash resumes instead of restarting.</li>
  <li><strong>A delete can fail quietly.</strong> Treat a 404 on delete as success, but check that the delete call actually ran. Otherwise unpublished products linger in search.</li>
  <li><strong>OpenSearch on AWS is ES 7.10.</strong> Tell ElasticPress with the <code>ep_elasticsearch_version</code> filter, and keep bulk requests under the domain's HTTP size limit.</li>
  <li><strong>A scoped user gets 403 on cluster APIs.</strong> Without <code>cluster_monitor</code>, <code>_cat/indices</code> and <code>wp elasticpress status</code> fail even though writes work. Grant it or use index-level calls.</li>
  <li><strong>Only tracked post types update in real time.</strong> FAQ and other custom types were indexed by the full build but weren't in the consumer's list, so a new one went missing until we noticed in verification.</li>
  <li><strong>Credentials never go on a command line or in a log.</strong> Pass passwords over stdin, read Secrets by key, and treat anything pasted into a chat or a ticket as leaked and rotate it.</li>
</ul>

<h2>What I'd do next</h2>

<ul>
  <li>Add the remaining custom post types to the consumer, then re-index the ones that slipped through.</li>
  <li>Alert on queue age and Maxwell lag, not just on errors. A silent stall is the failure that hurts.</li>
  <li>Move the storefront to the CDC index behind an alias, so future rebuilds are a build-then-flip instead of a risk.</li>
  <li>Give each consuming app its own read-only user instead of reusing a writer.</li>
</ul>

<p>The short version: read the binlog, send IDs, let the existing indexer build documents, and keep every read on a replica. Most of the work is in the failure handling, and that's where the queue earns its place.</p>

<p>Numbers come from production checks in November 2026. The store is anonymised, index and host names are placeholders, and code is simplified to the lines that matter. Service icons are from the official AWS Architecture, Google Cloud and Kubernetes icon sets, with the MySQL, Apache Kafka, WordPress and Python logos from Simple Icons; Maxwell has no official icon, so Figure 1 shows it as a Kubernetes Deployment.</p>
`

export const mysqlOpensearchCdc: LocalPost = {
    slug: 'real-time-mysql-to-opensearch-sync-with-binlog-cdc',
    title: 'Real-time MySQL to OpenSearch Sync with Binlog CDC',
    subtitle:
        'Keeping a 350k-product WooCommerce catalogue in sync with Amazon OpenSearch in seconds: Maxwell, Kafka, a dedupe queue and stock ElasticPress, reading only from a replica.',
    brief:
        'A supplier import rewrote prices with raw SQL and search stayed wrong for hours. Why save hooks and polling miss those writes, how a binlog CDC pipeline on a MySQL replica catches every one, the queue that makes failures safe, and how we proved the index matches, read-only.',
    coverImage: img('architecture.svg'),
    publishedAt: '2026-12-07',
    readTime: 18,
    tags: ['wordpress', 'mysql', 'cdc', 'opensearch', 'elasticpress', 'woocommerce', 'maxwell', 'kafka', 'kubernetes', 'gcp', 'aws'],
    html,
}

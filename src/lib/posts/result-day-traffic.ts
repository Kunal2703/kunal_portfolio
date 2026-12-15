import { asset, type LocalPost } from './types'

const img = asset('result-day-traffic')

const html = `
<p>A big results event went live, and within minutes 5 lakh+ users were on the site at the same time. I led and managed the infrastructure for this event, from pre-event testing to the live day. I've managed many high-traffic events in my DevOps journey, but this was the first time I handled traffic at this scale.</p>

<p>This post covers how we tested production before the event, what Grafana and Elastic APM showed us, the two issues we fixed, and how the same approach gave us a zero-error Black Friday.</p>

<table>
  <thead><tr><th>Real-time users at peak</th><th>Against our plan</th><th>Sessions on the day</th><th>Load tests</th><th>Black Friday</th></tr></thead>
  <tbody><tr><td>5 lakh+</td><td>about 2×</td><td>3.2M</td><td>2–3× expected traffic</td><td>0 errors</td></tr></tbody>
</table>

<h2>Why an event day is different</h2>

<p>Most traffic growth is gradual, and you see it coming in your dashboards weeks ahead. A results event is the opposite. The release time is announced, every user refreshes the page at the same moment, and traffic goes from normal to its peak in a few minutes.</p>

<p>There is no warm-up. Autoscalers react in minutes, but the spike arrives in seconds. Anything slightly wrong in production fails at the same moment for everyone.</p>

<figure>
  <img src="${img('ga-realtime.png')}" alt="A Google Analytics 4 realtime overview showing 500,000+ users in the last 30 minutes, with a per-minute bar chart that climbs steeply, peaks, then slowly declines." loading="lazy" />
  <figcaption>Figure 1. Google Analytics realtime a few minutes after the event went live. An approximate recreation, not a real screenshot. We had planned for roughly half of this traffic.</figcaption>
</figure>

<h2>The request flow on AWS</h2>

<p>The platform ran on Amazon EKS. Every request followed the same path, so a weak link anywhere along it affected every user:</p>

<ol>
  <li><strong>Amazon Route 53</strong> resolves the domain.</li>
  <li><strong>Akamai CDN</strong> serves cached pages and static files from the edge and forwards everything else to AWS.</li>
  <li>A <strong>Network Load Balancer</strong> passes traffic into the cluster.</li>
  <li>The <strong>Ingress-NGINX controller</strong> routes each request to the right Kubernetes Service.</li>
  <li>The <strong>Service</strong> spreads requests across ready NGINX and app pods, scaled by a CPU and memory based Horizontal Pod Autoscaler.</li>
  <li>The app talks to the data layer: <strong>Amazon RDS</strong> for writes and a <strong>read replica</strong> for reads, <strong>Redis</strong> for the backend cache and as the <strong>Celery</strong> broker, <strong>Elasticsearch</strong> for the search index, and <strong>Amazon S3</strong> for static assets.</li>
</ol>

<figure>
  <img src="${img('request-flow.png')}" alt="Architecture: users resolve through Route 53, reach Akamai CDN, then a Network Load Balancer in an AWS Region, then Ingress-NGINX, a Service, and NGINX and app pods with an HPA inside an Amazon EKS cluster, plus Celery workers. The app uses Amazon RDS and a read replica, Redis, Elasticsearch and Amazon S3. Prometheus with Grafana, Elastic APM and logs observe every layer." loading="lazy" />
  <figcaption>Figure 2. The request path: (1) DNS, (2) edge, (3) NLB, (4) Ingress-NGINX, (5) Service and pods, (6) data layer.</figcaption>
</figure>

<p>Prometheus metrics in Grafana, API traces in Elastic APM, and logs covered every layer. That is what let us see where things broke during testing.</p>

<h2>Testing production, on purpose</h2>

<p>Staging never has production's data size, network paths or noisy neighbours. The only reliable way to know how production behaves at 2–3× traffic is to send it 2–3× traffic, in a controlled window, with everyone watching.</p>

<figure>
  <img src="${img('test-loop.png')}" alt="Test loop: load test at 2 to 3 times expected traffic, observe metrics, logs and latency, find the bottleneck, fix, run again, and repeat until a run is clean." loading="lazy" />
  <figcaption>Figure 3. The pre-event test loop. Under load, the first thing that breaks hides everything behind it.</figcaption>
</figure>

<blockquote><strong>Testing in production safely.</strong> Run tests in agreed low-traffic windows, ramp up gradually rather than jumping straight to 3×, keep a kill switch on the load generator, and have someone watching real-user error rates the whole time. The goal is to find limits, not to cause an outage.</blockquote>

<p>The first round was not clean. Production had issues that normal traffic never exposed, and two of them needed fixing before the event.</p>

<h2>Issue 1: 404s from NGINX under load</h2>

<p>About 20 minutes into the first load test, as traffic approached 3×, Grafana lit up. A share of requests started returning <code>404</code>. The app pods were fine: it was the <strong>NGINX pods</strong> in front of them that kept getting restarted, again and again, and the ready endpoints of the <code>nginx</code> Service kept dropping to zero. Not every page broke: only the pages served through those restarting NGINX pods. Users on those pages got a plain NGINX 404.</p>

<figure>
  <img src="${img('nginx-404.png')}" alt="A plain NGINX error page reading 404 Not Found, nginx/1.24.0." loading="lazy" />
  <figcaption>Figure 4. What users saw on the affected pages. Recreated by us, not a real screenshot.</figcaption>
</figure>

<figure>
  <img src="${img('grafana-ingress-before.png')}" alt="Grafana dashboard for load test 1: 404 rate peaks around 4 to 5 percent, ready endpoints for the nginx service repeatedly fall to zero, NGINX pod CPU sits at its limit and NGINX pod restarts climb to over a hundred." loading="lazy" />
  <figcaption>Figure 5. Grafana during load test #1. As NGINX pod CPU hits its limit, NGINX pod restarts climb, ready endpoints fall to 0, and 404s peak at around 2–5% of all traffic. Illustrative, approximate data.</figcaption>
</figure>

<p>A 404 usually means the page doesn't exist, so it looked like a routing bug. But the pages existed and worked at normal traffic. The 404 wasn't coming from the application at all. It came from the Ingress-NGINX controller's default backend, which it serves when it has no ready NGINX pod to send a request to. The Kubernetes events confirmed it:</p>

<pre><code>$ kubectl get events -n web --sort-by=.lastTimestamp | tail -6
LAST SEEN   TYPE      REASON      OBJECT                   MESSAGE
14s         Warning   Unhealthy   pod/nginx-7d9f8c6b-x2kqp   Liveness probe failed: context deadline exceeded
14s         Normal    Killing     pod/nginx-7d9f8c6b-x2kqp   Container nginx failed liveness probe, will be restarted
11s         Warning   Unhealthy   pod/nginx-7d9f8c6b-m8tzr   Liveness probe failed: context deadline exceeded
11s         Normal    Killing     pod/nginx-7d9f8c6b-m8tzr   Container nginx failed liveness probe, will be restarted
6s          Warning   BackOff     pod/nginx-7d9f8c6b-q4wln   Back-off restarting failed container

$ kubectl get endpoints nginx -n web
NAME    ENDPOINTS   AGE
nginx   &lt;none&gt;      212d</code></pre>

<figure>
  <img src="${img('failure-chain.png')}" alt="Failure chain: CPU and memory hit 100 percent, the probe misses its deadline, Kubernetes kills the container, the Service has zero ready endpoints, and Ingress-NGINX returns its default 404 for the affected routes. Restarted NGINX pods get the same load, which creates a crash loop." loading="lazy" />
  <figcaption>Figure 6. How resource pressure becomes a 404. The probe restarted NGINX pods that were busy, not dead, which removed capacity exactly when it was needed most.</figcaption>
</figure>

<p>Once we knew the root cause, we fixed it and ran the same load test again. In the final run, the same 3× load passed with zero 404s, zero NGINX pod restarts and every endpoint ready the whole time.</p>

<figure>
  <img src="${img('grafana-ingress-after.png')}" alt="Grafana dashboard for load test 4: the same request rate with 404s near zero, ready endpoints scaling from 24 to 36, CPU well under its limit and no restarts." loading="lazy" />
  <figcaption>Figure 7. The same test after the fix. Illustrative, approximate data.</figcaption>
</figure>

<h2>Issue 2: database connection timeouts</h2>

<p>The same round of load testing also surfaced a second issue, one layer down. On a normal day, most services respond in 50–100 ms and the heavier ones in 300–500 ms. Under the test load, Elastic APM showed latency climbing to 800–1,000 ms on most services and to 3–5 seconds on some, and a small number of database connection timeout errors, around 1–2K over the test. It wasn't a big outage, but it was a real issue, and at result-day traffic it would only have got worse.</p>

<p>The cause is easy to miss: scaling out pods also scales out database connections. Each pod keeps its own connection pool, so as the HPA added pods, the connections grew too, while the RDS connection limit stayed the same.</p>

<figure>
  <img src="${img('apm-db-before.png')}" alt="Elastic APM overview before the fix: average latency rises to about 1 second, p95 to about 3 seconds and p99 to about 5 seconds, failed transaction rate under 1 percent, a few thousand database connection timeout errors, and RDS connections flat at the 500 limit." loading="lazy" />
  <figcaption>Figure 8. Elastic APM and RDS connections during the load test. Connections hit their limit, so new requests waited. Illustrative, approximate data.</figcaption>
</figure>

<p>We fixed the connection issue and repeated the test at the same load. RDS connections stayed under the limit, latency went back to normal and the database errors disappeared from Elastic APM.</p>

<figure>
  <img src="${img('apm-db-after.png')}" alt="Elastic APM overview after the fix: latency stays flat at normal levels, no errors found, and RDS connections stay below the limit." loading="lazy" />
  <figcaption>Figure 9. The same test after the fix. Illustrative, approximate data.</figcaption>
</figure>

<p>We found a few smaller issues in the same testing too. By the final rounds, a 2–3× test ran clean: no 404s, no connection timeouts, and API latency stayed flat.</p>

<h2>What we watched</h2>

<p>During every load test, and again on the day, we watched three things side by side. Each answers a different question, and you need all three to find a root cause instead of a symptom.</p>

<table>
  <thead><tr><th>Lens</th><th>What we tracked</th><th>What it told us</th></tr></thead>
  <tbody>
    <tr><td>Grafana</td><td>Requests/s by status, CPU and memory, restarts, ready endpoints, HPA replicas, EKS nodes, RDS connections</td><td>Is the platform running out of room?</td></tr>
    <tr><td>Logs and events</td><td>Ingress status codes, app errors, Kubernetes events such as probe failures</td><td>What exactly is failing, and since when?</td></tr>
    <tr><td>Elastic APM</td><td>Latency (avg, p95, p99), throughput, failed rate, error groups</td><td>How does it feel to a user? Which dependency is slow?</td></tr>
  </tbody>
</table>

<p>Issue 1 showed up first in Grafana and the Kubernetes events. Issue 2 showed up first in Elastic APM. Any one tool on its own would have pointed us at the wrong layer.</p>

<h2>Event day</h2>

<p>By the event day, the platform had passed repeated tests at 2–3× the traffic we expected. Our plan was based on the biggest traffic we had ever seen. The real traffic turned out to be about double that plan.</p>

<ul>
  <li><strong>Days before:</strong> final load test, changes frozen, capacity raised: higher HPA minimums, bigger EKS node groups, RDS scaled up, Akamai cache rules checked.</li>
  <li><strong>Morning:</strong> dashboards checked, alert thresholds tightened, on-call and escalation paths confirmed, runbook shared.</li>
  <li><strong>Before go-live:</strong> war room open, with Grafana, Elastic APM and GA realtime on screen.</li>
  <li><strong>Go-live:</strong> the event goes live and traffic rises almost vertically.</li>
  <li><strong>Peak:</strong> 5 lakh+ real-time users, about twice what we had planned for. We added capacity live as traffic went past the plan.</li>
  <li><strong>Evening:</strong> traffic tapered off and systems stayed stable.</li>
</ul>

<figure>
  <img src="${img('grafana-result-day.png')}" alt="Grafana event day overview: requests jump at go-live to about 24 thousand per second, web pods scale to about 800 and EKS nodes to about 275, a short 5xx and p95 latency spike lasts around 10 minutes, then everything settles." loading="lazy" />
  <figcaption>Figure 10. The event day in Grafana. Traffic jumps at go-live, pods and nodes scale out, and a short error window closes as capacity catches up. Illustrative, approximate data.</figcaption>
</figure>

<p>There was minimal downtime: a short window when traffic reached about double what we had planned for, and we recovered by scaling out on the spot. For a spike that size, which nobody had predicted, that's the result I'm proudest of. Without the pre-event testing, the 404 crash loop and the connection timeouts would have hit at the worst possible moment.</p>

<blockquote>The work that saved the event day happened in the weeks before it.</blockquote>

<h2>Black Friday: same playbook, zero errors</h2>

<p>Every event I manage teaches me something. For Black Friday, we took the lessons from that event and acted on them early: we load tested production, made the changes it needed and scaled up before the sale started.</p>

<p>Because of those precautions, Black Friday ran smoothly with zero errors.</p>

<h2>The high-traffic playbook</h2>

<ul>
  <li><strong>Know the shape of the spike.</strong> A results release jumps; a sale climbs. Plan capacity for the jump, not the average.</li>
  <li><strong>Load test production at 2–3× expected traffic</strong>, in safe windows, with a kill switch.</li>
  <li><strong>Fix one bottleneck at a time</strong> and test again after each fix.</li>
  <li><strong>Watch how pods behave at the limit.</strong> Restarts, ready endpoints and 404s tell you more than CPU graphs alone.</li>
  <li><strong>Check the database as pods scale.</strong> More pods put more pressure on the database, so test both together.</li>
  <li><strong>Pre-scale before the event.</strong> Autoscaling is a safety net, not the plan.</li>
  <li><strong>Watch Grafana, logs and APM together</strong>, with clear alert thresholds and GA realtime in the war room.</li>
  <li><strong>Plan for more than you expect.</strong> We planned for half of what actually came.</li>
  <li><strong>Write it down afterwards.</strong> Every event makes the next playbook better.</li>
</ul>

<h2>What I took away</h2>

<p>An event day isn't won at go-live. It's won in the weeks before, by finding every way production can break and fixing each one while there's still time. The two issues that mattered most only appeared under real load. No code review would have caught them.</p>

<p>I also learned that I genuinely enjoy these days: the war room, the live graphs, watching a platform you've prepared take a load nobody predicted. Across my DevOps journey and many events, this is the one I'm proudest of, and Black Friday showed the playbook works.</p>

<hr />

<p>Headline numbers are from the event day and are approximate: 500,000+ users in a 30-minute window, 3.2 million sessions, and about twice the traffic we had planned for. The Google Analytics, Grafana and Elastic APM figures are recreations with illustrative values, not real screenshots. Icons are from AWS Architecture Icons, the Kubernetes community icon set and Simple Icons.</p>
`

export const resultDayTraffic: LocalPost = {
    slug: 'handling-5-lakh-live-users-on-result-day',
    title: 'Event Day at Scale: Handling 5 Lakh+ Live Users',
    subtitle:
        'A big results event brought twice the traffic we had planned for. How production load testing, Grafana and Elastic APM found the issues early, and how the same playbook gave a zero-error Black Friday.',
    brief:
        'A big results event went live and traffic hit 5 lakh+ real-time users, about twice the plan. Load testing production at 2–3× surfaced 404s from NGINX pods restarting on liveness probes and RDS connection timeouts before the day, and the same playbook ran Black Friday with zero errors.',
    coverImage: img('request-flow.png'),
    publishedAt: '2026-12-15',
    readTime: 12,
    tags: ['devops', 'sre', 'kubernetes', 'aws', 'load-testing', 'grafana', 'eks', 'elastic-apm', 'ingress-nginx', 'observability'],
    html,
}

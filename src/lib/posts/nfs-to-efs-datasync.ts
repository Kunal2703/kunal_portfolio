import { asset, type LocalPost } from './types'

const img = asset('nfs-to-efs-datasync')

const html = `
<p>I recently moved an application's files from a Google Cloud Filestore NFS share to Amazon EFS with AWS DataSync. This post covers how DataSync works, how to set it up across GCP and AWS, how to run the copy safely, and the gotchas you only learn on a real migration.</p>

<h2>When you need this</h2>
<p>You are moving an application from Google Cloud to AWS. Its files (user uploads, media, shared content) live on a <strong>Filestore</strong> NFS share, and on AWS they will live on <strong>Amazon EFS</strong>. The app and database are the easy part. The files are where moves get slow and risky:</p>
<ul>
<li>There can be <strong>hundreds of thousands, or millions, of files</strong>.</li>
<li>The source is <strong>live</strong>: users keep uploading while you copy.</li>
<li>The copy goes <strong>across clouds</strong>, over the internet.</li>
<li>At cutover you need to <strong>prove</strong> nothing is missing.</li>
</ul>
<p><code>rsync</code> works for small trees. On big ones it is single-threaded, slow to scan, hard to throttle, and gives you no verification report. <strong>AWS DataSync</strong> is built for exactly this job, and it works fine with a source outside AWS.</p>

<h2>DataSync in two minutes</h2>
<p>DataSync has four building blocks. Once these are clear, everything else is configuration:</p>
<table>
  <thead><tr><th>Building block</th><th>What it is</th><th>In this migration</th></tr></thead>
  <tbody>
    <tr><td>Agent</td><td>A VM appliance from AWS that reads your source storage and streams data to the DataSync service over TLS.</td><td>A Compute Engine VM in GCP, next to the Filestore</td></tr>
    <tr><td>Location</td><td>A source or destination definition.</td><td>Source: NFS (Filestore share path). Destination: EFS (file system + folder)</td></tr>
    <tr><td>Task</td><td>The copy job: source + destination + options (what to compare, delete, preserve, throttle).</td><td>One task per share or folder you migrate</td></tr>
    <tr><td>Task execution</td><td>One run of a task. Run it as many times as you like. After the first, only changes are copied.</td><td>A first full copy, a few incremental runs, then one final run at cutover</td></tr>
  </tbody>
</table>
<p>Every execution goes through the same phases. Knowing them helps you read the console and plan your maintenance window:</p>
<table>
  <thead><tr><th>Phase</th><th>What happens</th><th>What drives the time</th></tr></thead>
  <tbody>
    <tr><td>Launching</td><td>The agent and service get ready.</td><td>Seconds</td></tr>
    <tr><td>Preparing</td><td>DataSync lists and compares source and destination to find what changed.</td><td><strong>Number of files</strong>, not GB</td></tr>
    <tr><td>Transferring</td><td>Changed files are copied, in parallel, encrypted in transit.</td><td>GB and your bandwidth cap</td></tr>
    <tr><td>Verifying</td><td>Checksums are compared on the destination.</td><td>Verify mode and file count</td></tr>
    <tr><td>Success / Error</td><td>A final status you can gate on, with file and byte counters.</td><td></td></tr>
  </tbody>
</table>

<h2>The architecture</h2>
<p>The key idea: <strong>the agent sits next to the source</strong>. It reads NFS locally inside GCP and sends the data out over HTTPS (TLS 443) to the DataSync service endpoint in your AWS region. DataSync then writes into EFS through network interfaces it creates in your VPC's private subnets.</p>
<figure>
  <img src="${img('architecture.png')}" alt="Architecture: Filestore and a DataSync agent VM in a GCP VPC send data over TLS 443 through Cloud NAT and the internet to AWS DataSync, which writes to Amazon EFS through ENIs in private subnets." loading="lazy" />
  <figcaption>Figure 1. NFS → EFS with DataSync. The agent reads Filestore inside GCP and sends the data to DataSync over TLS 443. DataSync writes it into EFS from network interfaces in your private subnets.</figcaption>
</figure>
<p>A few things this design gives you for free:</p>
<ul>
<li><strong>No inbound ports on the agent.</strong> It only makes outbound HTTPS connections.</li>
<li><strong>No NFS over the internet.</strong> NFS stays inside GCP, and only encrypted DataSync traffic crosses clouds.</li>
<li><strong>No VPN needed.</strong> The public endpoint works over the internet. If your company requires private links, DataSync also supports VPC endpoints.</li>
<li><strong>Tight access on AWS.</strong> The DataSync network interfaces get their own security group, which allows only outbound NFS (TCP 2049) to the EFS security group.</li>
</ul>

<h2>Before you start</h2>
<table>
  <thead><tr><th>Item</th><th>What you need</th></tr></thead>
  <tbody>
    <tr><td>Source</td><td>Filestore IP and share path, NFSv3 access from the agent's subnet, and the size <strong>and file count</strong> of what you will copy.</td></tr>
    <tr><td>Agent VM</td><td>At least 4 vCPU and 32 GB RAM (more RAM for tens of millions of files), an 80 GB disk, in the <strong>same zone</strong> as the Filestore, with outbound internet (external IP or Cloud NAT).</td></tr>
    <tr><td>EFS</td><td>A file system with mount targets in your private subnets. <strong>Elastic throughput</strong> is the easy choice for a bulk copy. Turn on encryption at rest.</td></tr>
    <tr><td>Security groups</td><td>A DataSync SG (egress TCP 2049 to EFS), and an EFS SG ingress rule allowing 2049 from it.</td></tr>
    <tr><td>IAM (optional)</td><td>A role DataSync can assume to mount EFS through an access point, if you use EFS IAM authorization.</td></tr>
    <tr><td>Logging</td><td>A CloudWatch log group and a resource policy that lets DataSync write to it.</td></tr>
  </tbody>
</table>

<h2>Step by step</h2>
<p>Each step shows the console first, then the same thing with the CLI. Console labels follow the AWS DataSync documentation; values in &lt;angle brackets&gt; are yours to fill in. The console screens are recreated for this post, so the real console may look slightly different.</p>
<ol>
<li><strong>Build the agent image for GCP.</strong> In the DataSync console, choose <strong>Agents → Create agent</strong>, pick <strong>Kernel-based Virtual Machine (KVM)</strong> and choose <strong>Download the image</strong>. You get a <code>.qcow2</code> image (inside a <code>.zip</code> for Basic mode). GCP imports raw disks, so convert it and upload it to Cloud Storage:

<figure>
  <img src="${img('step-1a-download-agent.png')}" alt="AWS DataSync Create agent page with the KVM hypervisor selected and a Download the image button." loading="lazy" />
  <figcaption>Step 1a. AWS DataSync console: choose KVM and download the agent image.</figcaption>
</figure>

<figure>
  <img src="${img('step-1b-create-image.png')}" alt="Google Cloud Compute Engine Create an image form with the source set to a Cloud Storage file." loading="lazy" />
  <figcaption>Step 1b. Google Cloud console: create a Compute Engine image from the uploaded file.</figcaption>
</figure>
<p>Or with the CLI:</p><pre><code>qemu-img convert -f qcow2 -O raw datasync-agent.qcow2 disk.raw
tar --format=oldgnu -Sczf datasync-agent.tar.gz disk.raw
gsutil cp datasync-agent.tar.gz gs://&lt;bucket&gt;/
gcloud compute images create datasync-agent \\
  --source-uri gs://&lt;bucket&gt;/datasync-agent.tar.gz</code></pre></li>

<li><strong>Start the agent VM</strong> in the Filestore's zone, with no service account and no extra network tags:

<figure>
  <img src="${img('step-2-agent-vm.png')}" alt="Google Cloud Create an instance form for the datasync-agent VM in the Filestore zone, e2-standard-8, 80 GB boot disk." loading="lazy" />
  <figcaption>Step 2. Google Cloud console: create the agent VM in the Filestore zone.</figcaption>
</figure>
<p>Or with the CLI:</p><pre><code>gcloud compute instances create datasync-agent \\
  --zone &lt;filestore-zone&gt; --machine-type e2-standard-8 \\
  --image datasync-agent --boot-disk-size 80GB \\
  --no-service-account --no-scopes</code></pre></li>

<li><strong>Activate the agent.</strong> The activation key is valid for about 30 minutes and can be used once. You can get it in two ways: let the console fetch it from the agent over port 80, or read it from the agent's local console. Log in as <code>admin</code> (you must change the temporary password), enter <strong>0</strong> to get an activation key, then give your AWS Region and endpoint type. The local console route means no inbound port to open. On GCP, reach it through the VM's serial console, then <strong>turn the serial port off again</strong>. In the DataSync console, choose <strong>Manually enter your agent's activation key</strong>.

<figure>
  <img src="${img('step-3a-activation-key.png')}" alt="The DataSync agent local console menu, with option 0 returning an activation key." loading="lazy" />
  <figcaption>Step 3a. Agent local console through the VM serial console. The menu is shortened; option 0 gets the activation key.</figcaption>
</figure>

<figure>
  <img src="${img('step-3b-activate-agent.png')}" alt="AWS DataSync Create agent page with public endpoints selected and the activation key entered manually." loading="lazy" />
  <figcaption>Step 3b. AWS DataSync console: activate the agent with the key.</figcaption>
</figure>
<p>Or with the CLI:</p><pre><code>aws datasync create-agent --agent-name gcp-agent \\
  --activation-key &lt;KEY&gt; --region &lt;aws-region&gt;</code></pre></li>

<li><strong>Create the source location (NFS).</strong> Go to <strong>Data transfer → Locations → Create location</strong> and choose <strong>Network File System (NFS)</strong>. Filestore basic tiers serve NFSv3, so open <strong>Additional settings</strong> and set the <strong>NFS version</strong> to 3.

<figure>
  <img src="${img('step-4-nfs-location.png')}" alt="AWS DataSync Create location form for an NFS source using the gcp-agent and the Filestore IP and share path." loading="lazy" />
  <figcaption>Step 4. AWS DataSync console: create the source location (the Filestore share).</figcaption>
</figure>
<p>Or with the CLI:</p><pre><code>aws datasync create-location-nfs \\
  --server-hostname &lt;filestore-ip&gt; \\
  --subdirectory /&lt;share&gt;/&lt;path-to-copy&gt; \\
  --on-prem-config AgentArns=&lt;agent-arn&gt; \\
  --mount-options Version=NFS3</code></pre></li>

<li><strong>Create the destination location (EFS).</strong> Choose <strong>Amazon EFS file system</strong>, then the file system, a private subnet and the DataSync security group. Turn on TLS for <strong>In-transit encryption</strong>. An access point and IAM role are optional, but they keep DataSync inside one folder:

<figure>
  <img src="${img('step-5-efs-location.png')}" alt="AWS DataSync Create location form for the Amazon EFS destination with subnet, security group, TLS, access point and IAM role." loading="lazy" />
  <figcaption>Step 5. AWS DataSync console: create the destination location (EFS).</figcaption>
</figure>
<p>Or with the CLI:</p><pre><code>aws datasync create-location-efs \\
  --efs-filesystem-arn &lt;efs-arn&gt; \\
  --ec2-config SubnetArn=&lt;private-subnet-arn&gt;,SecurityGroupArns=&lt;datasync-sg-arn&gt; \\
  --access-point-arn &lt;access-point-arn&gt; \\
  --file-system-access-role-arn &lt;role-arn&gt; \\
  --in-transit-encryption TLS1_2 \\
  --subdirectory /</code></pre></li>

<li><strong>Create the task.</strong> Go to <strong>Data transfer → Tasks → Create task</strong>, choose the NFS location as the source and the EFS location as the destination, then set the options explained in the next section:

<figure>
  <img src="${img('step-6-task-settings.png')}" alt="AWS DataSync Create task, Configure settings step: changed data only, overwrite on, deleted files removed, 50 MiB/s limit, copy ownership, permissions and timestamps, basic logging." loading="lazy" />
  <figcaption>Step 6. AWS DataSync console: the Configure settings page of the Create task wizard.</figcaption>
</figure>
<p>Or with the CLI:</p><pre><code>aws datasync create-task --name nfs-to-efs \\
  --source-location-arn &lt;nfs-location-arn&gt; \\
  --destination-location-arn &lt;efs-location-arn&gt; \\
  --cloud-watch-log-group-arn &lt;log-group-arn&gt; \\
  --options TransferMode=CHANGED,VerifyMode=ONLY_FILES_TRANSFERRED,\\
OverwriteMode=ALWAYS,PreserveDeletedFiles=REMOVE,Uid=INT_VALUE,Gid=INT_VALUE,\\
PosixPermissions=PRESERVE,Mtime=PRESERVE,Atime=BEST_EFFORT,\\
BytesPerSecond=52428800,LogLevel=BASIC</code></pre></li>

<li><strong>Run and watch it.</strong> Check that the task status is <strong>Available</strong>. Then choose <strong>Actions → Start with overriding options</strong> to set a bandwidth limit for this run only, and choose <strong>Start</strong>. Use <strong>See execution details</strong> to follow it:

<figure>
  <img src="${img('step-7a-start-task.png')}" alt="The task Actions menu with Start with overriding options and a 20 MiB/s bandwidth limit." loading="lazy" />
  <figcaption>Step 7a. Actions → Start with overriding options: set a bandwidth limit for this run only, then choose Start.</figcaption>
</figure>

<figure>
  <img src="${img('step-7b-execution.png')}" alt="Task execution details with every phase at Success and 205,227 files transferred and verified." loading="lazy" />
  <figcaption>Step 7b. Execution details: every phase reaches Success, and the file counts match.</figcaption>
</figure>
<p>Or with the CLI:</p><pre><code>EXEC=$(aws datasync start-task-execution --task-arn &lt;task-arn&gt; \\
  --override-options BytesPerSecond=20971520 \\
  --query TaskExecutionArn --output text)

aws datasync describe-task-execution --task-execution-arn "$EXEC" \\
  --query '{status:Status,files:FilesTransferred,verified:FilesVerified,bytes:BytesTransferred,error:Result.ErrorCode}'</code></pre>
Move on only when the status is <code>SUCCESS</code> and there is no error code.</li>
</ol>

<h2>Task options, and why each one matters</h2>
<table>
  <thead><tr><th>Option</th><th>Value</th><th>Why</th></tr></thead>
  <tbody>
    <tr><td>TransferMode</td><td><code>CHANGED</code></td><td>After the first run, only new or changed files are copied.</td></tr>
    <tr><td>VerifyMode</td><td><code>ONLY_FILES_TRANSFERRED</code></td><td>Checksums what was sent. Use <code>POINT_IN_TIME_CONSISTENT</code> to verify the whole tree; it is slower on big trees.</td></tr>
    <tr><td>OverwriteMode</td><td><code>ALWAYS</code></td><td>The destination always follows the source.</td></tr>
    <tr><td>PreserveDeletedFiles</td><td><code>REMOVE</code></td><td>A true mirror: files deleted on the source are deleted on EFS too.</td></tr>
    <tr><td>Uid / Gid</td><td><code>INT_VALUE</code></td><td>Keeps numeric owners, so permissions work the same on EFS.</td></tr>
    <tr><td>PosixPermissions / Mtime</td><td><code>PRESERVE</code></td><td>The app, caches and later incremental runs see identical files.</td></tr>
    <tr><td>BytesPerSecond</td><td>50 MiB/s default</td><td>Protects the live source. Override it per run.</td></tr>
    <tr><td>Schedule</td><td>none</td><td>Every run is a deliberate, manual start.</td></tr>
    <tr><td>LogLevel</td><td><code>BASIC</code></td><td>Errors and summaries go to CloudWatch.</td></tr>
  </tbody>
</table>
<blockquote><strong>REMOVE + ALWAYS is perfect before cutover and dangerous after it.</strong> Once your app writes to EFS, one more run would overwrite or delete everything written on AWS since the final sync. Delete the task (or remove it from Terraform) right after cutover.</blockquote>

<h2>Managing it with Terraform</h2>
<p>Everything above maps one-to-one to Terraform resources: <code>aws_datasync_agent</code>, <code>aws_datasync_location_nfs</code>, <code>aws_datasync_location_efs</code> and <code>aws_datasync_task</code>, plus <code>google_compute_image</code> and <code>google_compute_instance</code> on the GCP side. Make each stage an explicit switch so nothing runs by accident:</p>
<figure>
  <img src="${img('terraform-lifecycle.png')}" alt="Five Terraform stages: GCP agent module, always-on AWS resources, agent activation, copy job add, and copy job remove, followed by the pull request, plan, approval and apply flow." loading="lazy" />
  <figcaption>Figure 2. What Terraform creates and when. Each box shows the switch that turns it on and the resources it creates. Every apply goes through a reviewed plan.</figcaption>
</figure>
<pre><code>resource "aws_datasync_task" "copy" {
  name                     = "nfs-to-efs"
  source_location_arn      = aws_datasync_location_nfs.src.arn
  destination_location_arn = aws_datasync_location_efs.dst.arn
  cloudwatch_log_group_arn = aws_cloudwatch_log_group.ds.arn

  options {
    transfer_mode          = "CHANGED"
    verify_mode            = "ONLY_FILES_TRANSFERRED"
    overwrite_mode         = "ALWAYS"
    preserve_deleted_files = "REMOVE"
    uid                    = "INT_VALUE"
    gid                    = "INT_VALUE"
    posix_permissions      = "PRESERVE"
    mtime                  = "PRESERVE"
    bytes_per_second       = 52428800
    log_level              = "BASIC"
  }
}</code></pre>
<ul>
<li><strong>Activation key:</strong> pass it as a sensitive variable and add <code>ignore_changes = [activation_key]</code> on the agent. The key works only once.</li>
<li><strong>Throttle per run, not in code:</strong> <code>start-task-execution --override-options</code> leaves Terraform clean, while <code>update-task</code> causes drift.</li>
<li><strong>Validate inputs:</strong> absolute paths with no <code>..</code>, and refuse an unlimited (<code>-1</code>) bandwidth so nobody saturates the source by accident.</li>
</ul>

<h2>The migration workflow</h2>
<p>The copy runs in phases. The first full copy happens while the app is still live on GCP. Incremental runs keep EFS close behind. A short freeze with one final run makes the cutover small and provable:</p>
<figure>
  <img src="${img('migration-workflow.png')}" alt="Migration workflow in five phases: prepare, first full copy, stay in sync, freeze and final sync, cutover and clean up, with rollback notes." loading="lazy" />
  <figcaption>Figure 3. The NFS → EFS migration workflow, from preparation to cutover. Steps with an orange number need a human go before they run.</figcaption>
</figure>
<h3>Proving nothing is missing</h3>
<p>DataSync's status and checksums tell you the run succeeded. Before cutover, also compare file lists from both sides yourself. It takes minutes and it is the strongest evidence you can have:</p>
<pre><code>LIST='cd &lt;mount-path&gt; &amp;&amp; find . -type f -printf "%P\\n" | LC_ALL=C sort'
sh -c "$LIST" &gt; source.txt    # on a host that mounts the NFS share
sh -c "$LIST" &gt; target.txt    # on a host that mounts EFS

LC_ALL=C comm -23 source.txt target.txt | wc -l   # on source, missing on EFS: must be 0
LC_ALL=C comm -13 source.txt target.txt | wc -l   # only on EFS: should be ~0 with REMOVE</code></pre>
<p>If anything is missing, keep the freeze, run the task once more and compare again.</p>
<h3>Rollback</h3>
<p><strong>Before the app writes to EFS</strong>, rollback is free: DataSync only reads the source, so point the app back at the NFS share. <strong>After the app writes to EFS</strong>, the copy is one-way. New files would have to be copied back by hand (the <code>comm -13</code> list) or with a reverse task. Decide this before you cut over.</p>

<h2>Real numbers from a test run</h2>
<p>For one share of about 76 GB and 205K files, we ran the first copy off-peak with a 20 MiB/s throttle:</p>
<figure>
  <img src="${img('execution-phases.png')}" alt="A bar of the execution phases: prepare about 100 seconds, transfer about 4,000 seconds, verify about 94 seconds." loading="lazy" />
  <figcaption>Figure 4. Execution phases, about 4,200 seconds in total. Transfer took almost all of it.</figcaption>
</figure>

<figure>
  <img src="${img('progress.png')}" alt="A line chart of GB copied over time, rising almost straight from 0 to about 76 GB in about 68 minutes." loading="lazy" />
  <figcaption>Figure 5. GB copied over time. The line is almost straight: the 20 MiB/s cap, not the network or the agent, set the pace.</figcaption>
</figure>

<table>
  <thead><tr><th>Files copied and verified</th><th>Transferred</th><th>End to end at 20 MiB/s</th><th>Skipped or failed files</th></tr></thead>
  <tbody><tr><td>~205K</td><td>~76 GB</td><td>~70 min</td><td>0</td></tr></tbody>
</table>

<p><em>The numbers are approximate and rounded from a test run. The charts are recreated for this post.</em></p>

<ul>
<li><strong>Sizing rule:</strong> transfer time ≈ GB ÷ your cap. At 50 MiB/s (~52 MB/s), 100 GB takes about 35 minutes.</li>
<li><strong>File count changes the maths.</strong> With millions of small files, or 400K+ in one flat folder, the prepare and verify phases set the floor, not the bytes.</li>
<li><strong>Cost:</strong> DataSync is about $0.0125 per GB copied in Basic mode. Also budget for GCP internet egress and EFS write throughput.</li>
</ul>

<h2>Gotchas worth knowing up front</h2>

<h3>1. Measure what you will really copy</h3>
<p>Copy the folder you planned, not the share you assumed. In our test the folder held a preview copy too, so it was 2× the estimate. Measure both GB and file count with <code>du</code> and <code>find | wc -l</code>.</p>

<h3>2. Filestore's default export is wide open</h3>
<p>With no NFS export options, a Filestore share allows read-write, root access to the whole VPC network. Your agent can see everything on the share. Scope the task's subdirectory carefully, and add export rules if you can.</p>

<h3>3. Throttle to protect the source</h3>
<p>Live apps read the same share. A 50 MiB/s cap was about 12% of our Filestore's read limit. Run the first copy off-peak and watch source latency.</p>

<h3>4. Odd file owners are normal</h3>
<p>Root-owned folders and files with random uids show up on old shares. <code>INT_VALUE</code> copies them as they are. Fix them on purpose afterwards, not by accident.</p>

<h3>5. <code>chown -R</code> on EFS is slow</h3>
<p>EFS does one network round trip per file. A <code>chown -R</code> over 200K files timed out for us. Change only the wrong ones: <code>find … ( ! -user 33 -o ! -group 33 ) -exec chown -h 33:33 {} +</code>.</p>

<h3>6. Delete the task after cutover</h3>
<p>With REMOVE + ALWAYS, an accidental run after cutover copies the stale source over live EFS data. Removing the task and its locations does not touch the data on EFS.</p>

<h3>7. Always do a final sync</h3>
<p>A single copy leaves a gap: everything written between the copy and the cutover. A freeze, one final incremental run and a file-list compare close it.</p>

<h3>8. Close what you opened</h3>
<p>If you used the serial console for activation, turn it off and change the agent's default console password. The agent VM needs outbound 443 only.</p>

<h3>9. Pick the final verify mode early</h3>
<p><code>POINT_IN_TIME_CONSISTENT</code> verifies the full tree but makes the freeze longer on huge shares. <code>ONLY_FILES_TRANSFERRED</code> is faster. Decide before the window.</p>

<h3>10. Use elastic throughput on EFS</h3>
<p>Bursting throughput can run out of credits during a bulk copy. Elastic throughput scales with the load and you pay for what you use.</p>

<h2>Checklist</h2>
<ol>
<li>Measure the source: GB <strong>and</strong> file count, and look for huge flat folders.</li>
<li>Create EFS with mount targets, elastic throughput and encryption at rest.</li>
<li>Create the security groups (2049 only) and the CloudWatch log group.</li>
<li>Build the agent image, start the VM in the Filestore's zone, activate it, close the serial console.</li>
<li>Create the NFS and EFS locations and the task, with options reviewed.</li>
<li>Check that the EFS target folder is empty, because REMOVE mirrors the source.</li>
<li>Run the first copy off-peak with a throttle. Gate on SUCCESS.</li>
<li>Run incremental copies until the delta is small.</li>
<li>Freeze writes → final run → file-list compare → cut over.</li>
<li>Delete the task and locations. Keep the source read-only until you are confident.</li>
<li>Tear down the agent VM and image when the last migration is done.</li>
</ol>

<h2>Takeaway</h2>
<p>DataSync turns a cross-cloud NFS → EFS migration into a repeatable process. Put the agent next to the source, let it talk out over TLS, copy in phases, verify with both DataSync and a simple file-list compare, and disarm the task as soon as the cutover is done. Follow that, and moving even millions of files becomes a checklist instead of a gamble.</p>

<p><em>The commands use placeholders (in &lt;angle brackets&gt;). The numbers are approximate, and the diagrams are illustrations, not a live environment.</em></p>
`

export const nfsToEfsDatasync: LocalPost = {
    slug: 'migrate-nfs-from-filestore-to-efs-with-aws-datasync',
    title: 'Migrating NFS from Google Cloud Filestore to Amazon EFS with AWS DataSync',
    subtitle:
        'How DataSync works, how to set it up across GCP and AWS, how to run the copy safely, and the gotchas you only learn on a real migration.',
    brief:
        'A step-by-step guide to moving files from a Filestore NFS share to Amazon EFS with AWS DataSync: an agent VM next to the source, TLS to AWS, phased copies with a final sync, file-list verification, Terraform guardrails and real numbers from a 76 GB, 205K-file test run.',
    coverImage: img('architecture.png'),
    publishedAt: '2026-12-21',
    readTime: 12,
    tags: ['aws', 'gcp', 'datasync', 'efs', 'filestore', 'nfs', 'cloud-migration', 'terraform', 'devops'],
    html,
}

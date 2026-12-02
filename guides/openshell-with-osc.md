# Run an OpenShell 0.1.3 sandbox with Kata on OpenShift

Install OpenShell with Kata as the default RuntimeClass, connect to the gateway over mutual TLS, and verify that a workload runs inside a Kata VM. Then use curl and Python to test executable-specific network policy. This is an experimental OpenShift deployment for a test cluster.

| Component | Version |
| --- | --- |
| NVIDIA OpenShell CLI and Helm chart | `0.1.3` |
| ODH gateway, supervisor and sandbox runtime images | `v0.1.3-rhaiv.3` |

## Prerequisites

- You have access to an isolated test cluster running OpenShift 4.19 or later. This guide was validated on OpenShift 4.21 and Red Hat build of Agent Sandbox 0.9.0.
- You have installed OpenShift sandboxed containers Operator 1.13.1 and configured a Kata RuntimeClass. Creating a `KataConfig` reboots the affected workers and can take 10 to more than 60 minutes. Wait for the rollout to finish before continuing. [Red Hat KataConfig instructions](https://docs.redhat.com/en/documentation/openshift_sandboxed_containers/1.13/html/deploying_openshift_sandboxed_containers_on_bare-metal_servers/configure-osc-overview_metal-osc)
- You have cluster administrator permissions.
- You have installed the OpenShift CLI (`oc`) locally.
- You have installed the Openshell CLI locally.
- You have Helm installed locally.
- The Red Hat build of Agent Sandbox v0.9.0 is installed on the cluster via the Software Catalog.

> [!NOTE]
> OpenShell requires a default storage class that supports dynamic volume provisioning. The gateway and sandbox pods use PersistentVolumeClaims (PVCs) for database storage and workspace data.
>
> Managed OpenShift clusters, such as Red Hat OpenShift Service on AWS (ROSA), provide a default storage class. For self-managed clusters, verify that a default storage class is available by running:
>
> ```shell
> oc get storageclass
> ```
>
> The default storage class is marked with the `(default)` annotation. If your cluster does not have a default storage class that supports dynamic provisioning, see [OpenShift Container Platform Storage](https://docs.redhat.com/en/documentation/openshift_container_platform/4.21/html/storage/storage-overview).

## Prepare the cluster and CLI

Run the examples in Bash from the repository root on the `v0.1.3` branch. Log in to the cluster with `oc`. Bring a cluster-pullable workload image containing `sh`, `sleep`, `uname`, `readlink`, curl and Python 3.

Install the CLI package for your workstation from the [OpenShell v0.1.3 release](https://github.com/NVIDIA/OpenShell/releases/tag/v0.1.3). Check the CLI version, target cluster and Kata rollout:

```shell
openshell --version
oc whoami --show-server
oc get kataconfig
oc get nodes
oc get runtimeclass
```

Expect `openshell 0.1.3`. Choose the installed Kata class and verify that a Ready node matches its scheduling constraints. Use a fresh namespace and an unused local gateway name for this walkthrough.

```shell
KATA_RUNTIMECLASS=kata
OPENSHELL_NAMESPACE=openshell-kata
export OPENSHELL_GATEWAY=openshift-kata-013
export OPENSHELL_WORKSPACE=default

oc get runtimeclass "$KATA_RUNTIMECLASS" -o yaml
oc create namespace "$OPENSHELL_NAMESPACE"
DOMAIN=$(oc get ingresses.config.openshift.io cluster -o jsonpath='{.spec.domain}')
ROUTE_HOST="openshell-${OPENSHELL_NAMESPACE}.${DOMAIN}"
```

## Approve the Kata RuntimeClass

OpenShell's default resource admission policy checks for a cluster-wide approval label on the RuntimeClass. Inspect it first:

```shell
oc get runtimeclass "$KATA_RUNTIMECLASS" --show-labels
```

If `openshell.ai/sandbox-attachable=true` is already present, proceed to installation. If the label is absent and you intend to make this class available to OpenShell gateways, add it and record that you added it for cleanup. Resolve any conflicting label with the cluster administrator.

```shell
oc label runtimeclass "$KATA_RUNTIMECLASS" openshell.ai/sandbox-attachable=true
```

## Install the gateway with Kata enabled

The [OpenShift values file](../examples/openshift/values-odh.yaml) pins the gateway, supervisor and sandbox runtime to ODH images. The install sets the default RuntimeClass for new workloads and includes the Route hostname in the server certificate. This example uses the chart's single-replica SQLite storage.

```shell
helm install openshell oci://ghcr.io/nvidia/openshell/helm-chart \
  --version 0.1.3 \
  --namespace "$OPENSHELL_NAMESPACE" \
  -f examples/openshift/values-odh.yaml \
  --set-string "pkiInitJob.serverDnsNames[0]=$ROUTE_HOST" \
  --set-string "server.defaultRuntimeClassName=$KATA_RUNTIMECLASS" \
  --wait --timeout 5m

oc -n "$OPENSHELL_NAMESPACE" create route passthrough openshell \
  --service=openshell --port=8080 --hostname="$ROUTE_HOST"
```

## Connect to the gateway

Import the chart-generated client certificate, private key and CA into the local gateway registration. The subshell stages them in a private temporary directory and removes it after registration.

```shell
(
  set -eu -o pipefail
  umask 077
  bundle=$(mktemp -d)
  trap 'rm -rf -- "$bundle"' EXIT
  mkdir "$bundle/client"
  oc -n "$OPENSHELL_NAMESPACE" get secret openshell-client-tls \
    -o jsonpath='{.data.ca\.crt}' | base64 -d > "$bundle/ca.crt"
  oc -n "$OPENSHELL_NAMESPACE" get secret openshell-client-tls \
    -o jsonpath='{.data.tls\.crt}' | base64 -d > "$bundle/client/tls.crt"
  oc -n "$OPENSHELL_NAMESPACE" get secret openshell-client-tls \
    -o jsonpath='{.data.tls\.key}' | base64 -d > "$bundle/client/tls.key"
  OPENSHELL_LOCAL_TLS_DIR="$bundle" openshell gateway add "https://$ROUTE_HOST" \
    --local --name "$OPENSHELL_GATEWAY"
)
openshell status
```

Check that the endpoint matches your Route and the status shows `Connected`, mTLS authentication and server version `0.1.3-rhaiv.3`. If TLS verification fails, compare the Route hostname with the server DNS name passed to Helm.

## Create a workload and verify Kata

Replace the image placeholder with your workload image. Start a sandbox with the repository's deny-network policy and keep it running for inspection.

```shell
WORKLOAD_IMAGE='<your-registry/your-workload-image:tag>'
openshell sandbox create --name kata-demo --from "$WORKLOAD_IMAGE" \
  --policy examples/policies/deny-network.yaml --detach -- sleep infinity

POD_NAME="${OPENSHELL_WORKSPACE}--kata-demo"
oc -n "$OPENSHELL_NAMESPACE" wait --for=condition=Ready "pod/$POD_NAME" --timeout=300s
oc -n "$OPENSHELL_NAMESPACE" get pod "$POD_NAME" \
  -o custom-columns='POD:.metadata.name,RUNTIMECLASS:.spec.runtimeClassName,PHASE:.status.phase,NODE:.spec.nodeName'
openshell sandbox exec kata-demo -- uname -r
```

The workload pod should show the selected Kata RuntimeClass and phase `Running`. The last command reads the guest kernel version. On guests that expose DMI, you can also inspect the virtual machine identity:

```shell
oc -n "$OPENSHELL_NAMESPACE" exec "$POD_NAME" -c agent -- \
  cat /sys/class/dmi/id/sys_vendor /sys/class/dmi/id/product_name
```

If admission fails, check the RuntimeClass approval label. If the pod stays Pending, inspect its events with `oc -n "$OPENSHELL_NAMESPACE" describe pod "$POD_NAME"`. Check eligible nodes and PVC binding before retrying.

If the pod schedules but the sandbox fails to start, check its container logs for a Landlock or seccomp notification probe failure. The Kata guest kernel and runtime profile must allow both Landlock and unprivileged seccomp user notification. [OpenShell 0.1.3 runtime requirements](https://github.com/NVIDIA/OpenShell/blob/v0.1.3/docs/kubernetes/openshift.mdx)

## Verify network policy inside the sandbox

Inspect the effective policy. With an empty `network_policies` map, curl should fail. Look for a corresponding `DENIED` event for curl and `github.com:443` to distinguish a policy denial from a DNS or connectivity error.

```shell
openshell policy get kata-demo --full
openshell sandbox exec kata-demo -- curl -I --max-time 20 https://github.com
openshell logs kata-demo --source sandbox -n 200
```

Grant only the workload image's canonical curl executable read-only access to that endpoint. Wait for the policy revision, then try both clients:

```shell
CURL_BINARY=$(openshell sandbox exec kata-demo -- sh -c 'readlink -f "$(command -v curl)"')
openshell policy update kata-demo --add-endpoint github.com:443:read-only:rest:enforce \
  --binary "$CURL_BINARY" --wait
openshell sandbox exec kata-demo -- curl -I --max-time 20 https://github.com
openshell sandbox exec kata-demo -- python3 -c \
  "import urllib.request; urllib.request.urlopen('https://github.com', timeout=10)"
openshell logs kata-demo --source sandbox -n 300
```

Expect an HTTP response for curl and a connection or permission error for Python. Confirm the audit log records `ALLOWED` for curl and `DENIED` for Python at the same destination. If both succeed, inspect the effective policy for additional grants.

## Remove the test installation

Delete the sandbox while the gateway is available. The following cleanup also deletes the dedicated namespace, including its gateway data PVC, and removes the local registration.

```shell
openshell sandbox delete kata-demo &&
  helm uninstall openshell -n "$OPENSHELL_NAMESPACE" --wait &&
  oc delete namespace "$OPENSHELL_NAMESPACE" &&
  openshell gateway remove "$OPENSHELL_GATEWAY"
unset OPENSHELL_GATEWAY OPENSHELL_WORKSPACE
```

If you added the approval label during this walkthrough and no other gateway relies on it, remove it:

```shell
oc label runtimeclass "$KATA_RUNTIMECLASS" openshell.ai/sandbox-attachable-
```

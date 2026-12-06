#!/usr/bin/env bash
# Deploys the fix runner as a Cloud Run Job in ovai-501913, triggered by Cloud Scheduler every 15 minutes.
# Idempotent: run it again after a change to rebuild and redeploy. Run from anywhere; it works from the repository root.
#
# Needs: gcloud logged in as a project owner, and three Secret Manager secrets created by hand first:
#   fixer-anthropic-api-key, fixer-gh-token (the bot account's token), fixer-aimeko-token.
#
# The secrets are read here, at deploy time, and set as job environment variables. The job's service account has no
# Secret Manager role and no Cloud Run role: scanned code runs inside the job, and if it reaches the metadata server
# the token it gets can only touch the lock bucket. Rerun this script after rotating a secret.
set -euo pipefail

PROJECT="${PROJECT:-ovai-501913}"
REGION="${REGION:-europe-west1}"
REPO="${REPO:-vcs}"
JOB="${JOB:-fixer}"
TAG="${TAG:-$(git rev-parse --short HEAD)}"
LOCK_BUCKET="${LOCK_BUCKET:-${PROJECT}-fixer-lock}"
RUNNER_SA="fixer-runner@${PROJECT}.iam.gserviceaccount.com"
INVOKER_SA="fixer-invoker@${PROJECT}.iam.gserviceaccount.com"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/${REPO}/fixer:${TAG}"

cd "$(git rev-parse --show-toplevel)"
gcloud config set project "$PROJECT" >/dev/null

echo "APIs"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  cloudscheduler.googleapis.com secretmanager.googleapis.com storage.googleapis.com

echo "Artifact Registry"
gcloud artifacts repositories describe "$REPO" --location "$REGION" >/dev/null 2>&1 \
  || gcloud artifacts repositories create "$REPO" --location "$REGION" --repository-format docker

echo "Service accounts"
gcloud iam service-accounts describe "$RUNNER_SA" >/dev/null 2>&1 \
  || gcloud iam service-accounts create fixer-runner --display-name "Fix runner (no secret access)"
gcloud iam service-accounts describe "$INVOKER_SA" >/dev/null 2>&1 \
  || gcloud iam service-accounts create fixer-invoker --display-name "Fix runner scheduler"

echo "Lock bucket"
gcloud storage buckets describe "gs://${LOCK_BUCKET}" >/dev/null 2>&1 \
  || gcloud storage buckets create "gs://${LOCK_BUCKET}" --location "$REGION" --uniform-bucket-level-access
gcloud storage buckets add-iam-policy-binding "gs://${LOCK_BUCKET}" \
  --member "serviceAccount:${RUNNER_SA}" --role roles/storage.objectUser >/dev/null

echo "Build ${IMAGE}"
gcloud builds submit . --region "$REGION" --config fixer/cloudbuild.yaml --ignore-file fixer/.gcloudignore \
  --substitutions "_REGION=${REGION},_REPO=${REPO},_TAG=${TAG}"
DIGEST="$(gcloud artifacts docker images describe "$IMAGE" --format 'value(image_summary.digest)')"

echo "Job ${JOB}"
ENV_FILE="$(mktemp)"
chmod 600 "$ENV_FILE"
trap 'rm -f "$ENV_FILE"' EXIT
secret() { gcloud secrets versions access latest --secret "$1"; }
yaml_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/''/g")"; }
{
  echo "ANTHROPIC_API_KEY: $(yaml_quote "$(secret fixer-anthropic-api-key)")"
  echo "GH_TOKEN: $(yaml_quote "$(secret fixer-gh-token)")"
  echo "AIMEKO_TOKEN: $(yaml_quote "$(secret fixer-aimeko-token)")"
  echo "FIXER_LOCK_BUCKET: '${LOCK_BUCKET}'"
  echo "FIXER_LOCK_STALE_HOURS: '25'"
  echo "FIXER_IMAGE_DIGEST: '${DIGEST}'"
  echo "FIXER_MODEL: '${FIXER_MODEL:-claude-sonnet-5-5}'"
  echo "FIXER_MAX_BUDGET_USD: '${FIXER_MAX_BUDGET_USD:-20}'"
  echo "FIXER_MAX_TURNS: '${FIXER_MAX_TURNS:-40}'"
  echo "FIXER_MAX_RESCANS: '${FIXER_MAX_RESCANS:-3}'"
  echo "FIXER_GIT_NAME: '${FIXER_GIT_NAME:-vibecodedshit fixer}'"
  [ -n "${FIXER_GIT_EMAIL:-}" ] && echo "FIXER_GIT_EMAIL: '${FIXER_GIT_EMAIL}'"
  true
} >"$ENV_FILE"
gcloud run jobs deploy "$JOB" --region "$REGION" --image "$IMAGE" \
  --service-account "$RUNNER_SA" --env-vars-file "$ENV_FILE" \
  --execution-environment gen2 --cpu 4 --memory 16Gi \
  --task-timeout 24h --max-retries 0 --tasks 1 --parallelism 1

echo "Scheduler"
gcloud run jobs add-iam-policy-binding "$JOB" --region "$REGION" \
  --member "serviceAccount:${INVOKER_SA}" --role roles/run.invoker >/dev/null
URI="https://run.googleapis.com/v2/projects/${PROJECT}/locations/${REGION}/jobs/${JOB}:run"
if gcloud scheduler jobs describe "${JOB}-every-15m" --location "$REGION" >/dev/null 2>&1; then
  gcloud scheduler jobs update http "${JOB}-every-15m" --location "$REGION" --schedule '*/15 * * * *' \
    --uri "$URI" --http-method POST --oauth-service-account-email "$INVOKER_SA"
else
  gcloud scheduler jobs create http "${JOB}-every-15m" --location "$REGION" --schedule '*/15 * * * *' \
    --uri "$URI" --http-method POST --oauth-service-account-email "$INVOKER_SA"
fi
echo "Done: ${JOB} runs every 15 minutes."

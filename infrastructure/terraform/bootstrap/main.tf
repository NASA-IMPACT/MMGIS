data "aws_caller_identity" "current" {}

# Reference the account's existing GitHub OIDC provider — never create it here.
data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

# The account's default Secrets Manager key. Resolved here because its ARN
# carries the (never-committed) account id and its key id is account-specific.
data "aws_kms_key" "secretsmanager_default" {
  key_id = "alias/aws/secretsmanager"
}

locals {
  account_id = data.aws_caller_identity.current.account_id
  region     = var.region

  # GitHub Environment names must match these exactly: the OIDC subject of an
  # environment-bound job ends in :environment:<env>, and renaming an
  # Environment breaks every AssumeRoleWithWebIdentity here.
  environments = toset(["development", "production"])

  # Bucket names are S3-global, so they carry the (never-committed) account id.
  state_bucket_names     = { for env in local.environments : env => "mmgis-${env}-tfstate-${local.account_id}" }
  bootstrap_state_bucket = "mmgis-bootstrap-tfstate-${local.account_id}"

  # The audience is always sts.amazonaws.com for GitHub's provider.
  oidc_aud = "sts.amazonaws.com"

  # The repository is identified by GitHub's numeric ids, never by name, so a
  # rename of the repository or the organization cannot lock CI out. Every
  # trust policy pins it twice:
  #   - oidc_repository_conditions: exact matches on the token's repository_id
  #     and repository_owner_id claims. This is what decides which repository
  #     may sign in.
  #   - the subject patterns below: the repository's subject is
  #     repo:<owner>@<owner id>/<name>@<repo id>:<context>, and the two names
  #     are wildcarded. This is what decides which environment (or the
  #     pull_request context) may sign in, and IAM requires a subject
  #     condition on every GitHub trust policy regardless.
  oidc_repository_conditions = {
    "token.actions.githubusercontent.com:aud"                 = local.oidc_aud
    "token.actions.githubusercontent.com:repository_id"       = var.github_repository_id
    "token.actions.githubusercontent.com:repository_owner_id" = var.github_repository_owner_id
  }
  oidc_sub_prefix  = "repo:*@${var.github_repository_owner_id}/*@${var.github_repository_id}"
  environment_subs = { for env in local.environments : env => "${local.oidc_sub_prefix}:environment:${env}" }
  pull_request_sub = "${local.oidc_sub_prefix}:pull_request"
}

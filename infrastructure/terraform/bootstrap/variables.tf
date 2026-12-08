variable "region" {
  description = "AWS region for the state buckets and all regional ARNs baked into the role policies. Safe to commit as a default."
  type        = string
  default     = "us-west-2"
}

variable "github_repository_id" {
  description = "GitHub's numeric id of the repository whose Actions runs may assume the OIDC roles. It never changes, so the trust survives a repository rename. Read it with `gh api repos/<owner>/<name> --jq .id`. Not a secret."
  type        = string
  default     = "1135112903" # NASA-IMPACT/veda-viz-framework
}

variable "github_repository_owner_id" {
  description = "GitHub's numeric id of the organization that owns the repository. Read it with `gh api repos/<owner>/<name> --jq .owner.id`. Not a secret."
  type        = string
  default     = "22798984" # NASA-IMPACT
}

variable "project_id" {
  description = "Target GCP project ID (e.g. your Gemini project)."
  type        = string
}

variable "region" {
  description = "GCP region (us-central1 aligns with Always-Free Tier)."
  type        = string
  default     = "us-central1"
}

variable "image" {
  description = "Container image URI in Artifact Registry."
  type        = string
}

variable "allowed_origins" {
  description = "Comma-separated CORS origins allowed to read /api/build-info."
  type        = string
  default     = "https://allen5288.github.io"
}

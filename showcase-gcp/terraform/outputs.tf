output "service_url" {
  description = "Live DevOps showcase Cloud Run HTTPS URL"
  value       = google_cloud_run_v2_service.devops_showcase.uri
}

output "artifact_registry_repo" {
  description = "Artifact Registry repository URI"
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.showcase.repository_id}"
}

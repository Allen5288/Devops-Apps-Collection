resource "google_project_service" "apis" {
  for_each = toset([
    "run.googleapis.com",
    "artifactregistry.googleapis.com",
    "cloudbuild.googleapis.com",
    "iam.googleapis.com",
  ])
  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

# Artifact Registry with strict cleanup policy to stay within 0.5 GB Always-Free Tier
resource "google_artifact_registry_repository" "showcase" {
  project       = var.project_id
  location      = var.region
  repository_id = "showcase-apps"
  format        = "DOCKER"
  description   = "Container registry for Allen Xie repository showcases (auto-pruned)"

  cleanup_policies {
    id     = "keep-latest-3"
    action = "KEEP"
    most_recent_versions {
      keep_count = 3
    }
  }

  # A KEEP policy alone never removes old digests; pair it with DELETE.
  cleanup_policies {
    id     = "delete-older-than-30d"
    action = "DELETE"
    condition {
      older_state = "ANY"
      older_than  = "2592000s"
    }
  }

  depends_on = [google_project_service.apis]
}

resource "google_service_account" "showcase_runner" {
  project      = var.project_id
  account_id   = "sa-devops-showcase"
  display_name = "DevOps Showcase Cloud Run Runtime (Zero-Privilege)"
}

resource "google_cloud_run_v2_service" "devops_showcase" {
  project  = var.project_id
  name     = "devops-apps-showcase"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_ALL"

  template {
    service_account                  = google_service_account.showcase_runner.email
    timeout                          = "15s"
    max_instance_request_concurrency = 40

    scaling {
      min_instance_count = 0
      max_instance_count = 1
    }

    containers {
      image = var.image
      ports {
        container_port = 8080
      }
      resources {
        limits = {
          cpu    = "1"
          memory = "256Mi"
        }
      }
      startup_probe {
        http_get {
          path = "/health"
        }
        initial_delay_seconds = 1
        period_seconds        = 5
        failure_threshold     = 3
      }
      liveness_probe {
        http_get {
          path = "/health"
        }
        period_seconds = 30
      }
      env {
        name  = "ALLOWED_ORIGINS"
        value = var.allowed_origins
      }
    }
  }

  depends_on = [google_project_service.apis]
}

resource "google_cloud_run_v2_service_iam_member" "public_viewer" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.devops_showcase.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

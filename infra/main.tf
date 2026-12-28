# The reserve-once service on Cloud Run with a SIMULATED battery beside it, and Cloud SQL.
# Written and validated only. Nothing here was ever applied. See README.md for cost and deletion.

terraform {
  required_version = ">= 1.6"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 7.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
  # The budget API needs a quota project when a person's own credentials are used.
  billing_project       = var.project_id
  user_project_override = true
}

resource "google_project_service" "api" {
  for_each = toset([
    "artifactregistry.googleapis.com",
    "billingbudgets.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "iam.googleapis.com",
    "run.googleapis.com",
    "secretmanager.googleapis.com",
    "sqladmin.googleapis.com",
  ])
  service            = each.key
  disable_on_destroy = false
}

# Alerts only. A budget does not stop spending.
resource "google_billing_budget" "monthly" {
  billing_account = var.billing_account
  display_name    = "reserve-once monthly budget"

  budget_filter {
    projects = ["projects/${data.google_project.this.number}"]
  }
  amount {
    specified_amount {
      currency_code = var.budget_currency
      units         = tostring(var.budget_amount)
    }
  }
  dynamic "threshold_rules" {
    for_each = [0.5, 0.9, 1.0]
    content {
      threshold_percent = threshold_rules.value
    }
  }
  depends_on = [google_project_service.api]
}

data "google_project" "this" {}

resource "google_artifact_registry_repository" "images" {
  repository_id = "reserve-once"
  location      = var.region
  format        = "DOCKER"
  depends_on    = [google_project_service.api]
}

# A deleted Cloud SQL name stays reserved for some days, so each create gets a new one.
resource "random_id" "database" {
  byte_length = 3
}

resource "google_sql_database_instance" "db" {
  name                = "reserve-once-${random_id.database.hex}"
  database_version    = "POSTGRES_16"
  region              = var.region
  deletion_protection = false # so that `terraform destroy` removes everything

  settings {
    # The smallest shared-core tier. It exists only in the ENTERPRISE edition and has no SLA.
    edition         = "ENTERPRISE"
    tier            = "db-f1-micro"
    disk_type       = "PD_SSD"
    disk_size       = 10
    disk_autoresize = false
    backup_configuration {
      enabled = false # simulated data only; turn on for anything real
    }
    ip_configuration {
      # A public address with no allowed networks. Only the IAM-checked connector gets in.
      ipv4_enabled = true
      ssl_mode     = "ENCRYPTED_ONLY"
    }
  }
  depends_on = [google_project_service.api]
}

resource "google_sql_database" "app" {
  name     = "reserve_once"
  instance = google_sql_database_instance.db.name
}

# The password is also in the Terraform state. Keep the state private.
resource "random_password" "database" {
  length  = 32
  special = false
}

resource "google_sql_user" "app" {
  name     = "reserve_once"
  instance = google_sql_database_instance.db.name
  password = random_password.database.result
}

resource "google_secret_manager_secret" "database" {
  secret_id = "reserve-once-db-password"
  replication {
    auto {}
  }
  depends_on = [google_project_service.api]
}

resource "google_secret_manager_secret_version" "database" {
  secret      = google_secret_manager_secret.database.id
  secret_data = random_password.database.result
}

resource "google_service_account" "app" {
  account_id   = "reserve-once"
  display_name = "reserve-once runtime"
}

resource "google_project_iam_member" "sql_client" {
  project = var.project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:${google_service_account.app.email}"
}

resource "google_secret_manager_secret_iam_member" "read_password" {
  secret_id = google_secret_manager_secret.database.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.app.email}"
}

resource "google_cloud_run_v2_service" "app" {
  name                = "reserve-once"
  location            = var.region
  deletion_protection = false

  template {
    service_account = google_service_account.app.email
    # One instance at most: the simulated battery keeps its journal in memory, and a small
    # database has few connections. It also caps what a busy month can cost.
    scaling {
      min_instance_count = 0
      max_instance_count = 1
    }

    containers {
      name  = "app"
      image = var.image
      ports {
        container_port = 8200
      }
      resources {
        limits = {
          cpu    = "1"
          memory = "768Mi"
        }
        startup_cpu_boost = true
      }
      env {
        name  = "RK_DB_URL"
        value = "jdbc:postgresql:///${google_sql_database.app.name}?cloudSqlInstance=${google_sql_database_instance.db.connection_name}&socketFactory=com.google.cloud.sql.postgres.SocketFactory"
      }
      env {
        name  = "RK_DB_USER"
        value = google_sql_user.app.name
      }
      env {
        name = "RK_DB_PASSWORD"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.database.secret_id
            version = google_secret_manager_secret_version.database.version
          }
        }
      }
      env {
        name  = "RK_DB_POOL"
        value = "5"
      }
    }

    containers {
      name    = "simulated-battery"
      image   = var.image
      command = ["java"]
      args = [
        "-cp", "/app/reserve-once.jar",
        "-Dloader.main=dev.reqkeeper.once.SimulatedBattery",
        "org.springframework.boot.loader.launch.PropertiesLauncher",
      ]
      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }
    }
  }

  depends_on = [
    google_project_iam_member.sql_client,
    google_secret_manager_secret_iam_member.read_password,
  ]
}

# No public access: the service has no login of its own. Only these principals can call it.
resource "google_cloud_run_v2_service_iam_member" "viewer" {
  for_each = toset(var.viewers)
  name     = google_cloud_run_v2_service.app.name
  location = var.region
  role     = "roles/run.invoker"
  member   = each.key
}

output "url" {
  value = google_cloud_run_v2_service.app.uri
}

output "image_repository" {
  value = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.images.repository_id}"
}

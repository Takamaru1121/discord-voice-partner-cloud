terraform {
  required_version = ">= 1.5.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 5.0"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
  zone    = var.zone
}

# 1. ボット実行用の最小権限サービスアカウント（Firestore読み書きのみ許可）
resource "google_service_account" "bot_sa" {
  account_id   = "discord-voice-bot-sa"
  display_name = "Discord Voice Partner Bot Service Account"
}

resource "google_project_iam_member" "firestore_user" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.bot_sa.email}"
}

# 2. 24時間稼働用 Compute Engine インスタンス（Always Free枠対象 e2-micro）
resource "google_compute_instance" "bot_vm" {
  name         = "discord-voice-partner-vm"
  machine_type = "e2-micro"
  zone         = var.zone
  tags         = ["discord-bot"]

  boot_disk {
    initialize_params {
      image = "debian-cloud/debian-12"
      size  = 10
    }
  }

  network_interface {
    network = "default"
    access_config {
      # 外部通信（Discord Gateway / Voice UDP / Gemini API / Firestore）用エフェメラルIP
    }
  }

  service_account {
    email  = google_service_account.bot_sa.email
    scopes = ["cloud-platform"]
  }

  # 初回起動時に Docker と Docker Compose を自動セットアップ
  metadata_startup_script = <<-SCRIPT
    #!/bin/bash
    apt-get update
    apt-get install -y docker.io docker-compose-plugin git
    systemctl enable --now docker
  SCRIPT
}

output "vm_external_ip" {
  description = "External IP of the Discord Bot VM"
  value       = google_compute_instance.bot_vm.network_interface[0].access_config[0].nat_ip
}

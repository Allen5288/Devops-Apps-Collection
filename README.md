# DevOps Apps Collection

> **Live Interactive Showcase:** [allen5288.github.io/Devops-Apps-Collection](https://allen5288.github.io/Devops-Apps-Collection/) · **Main Portfolio:** [allen5288.github.io](https://allen5288.github.io/) · **GCP Cloud Run Deploy:** [`showcase-gcp/`](./showcase-gcp/)

This repository is a collection of hands-on DevOps practice projects, covering topics such as Docker, CI/CD pipelines, deployment automation, Kubernetes, and more. Each subfolder contains a focused example or mini-project with its own documentation and code.

## Contents

- **Docker**: Multi-stage builds (13-part measured study in `00 - Docker/docker-multi-stage.md`), Flask containerization, and multi-container Docker Compose stacks.
- **CI/CD & DevSecOps**: GitHub Actions + Trivy `HIGH,CRITICAL` scan gate + CycloneDX SBOM + GCP Cloud Run deploy (`.github/workflows/devsecops-gcp.yml` and `showcase-gcp/`).
- **Deployment**: Automated scale-to-zero Cloud Run deployment scripts and Terraform IaC (`showcase-gcp/terraform/`).
- **Kubernetes**: Basic and advanced usage of Kubernetes (EKS + ArgoCD + Prometheus/Grafana) for container orchestration.
- **Other DevOps Tools**: Terraform, Ansible, Helm, and more (to be added).

## How to Use

1. Browse the subfolders for topic-specific examples.
2. Each project contains its own README.md with setup and usage instructions.
3. Clone or fork this repo to experiment and learn DevOps by doing!
4. update submodule code

```bash
git submodule init
git submodule update
```


## Prerequisites
- [Docker Desktop](https://www.docker.com/products/docker-desktop)
- [Git](https://git-scm.com/)
- (Optional) [kubectl](https://kubernetes.io/docs/tasks/tools/) and a local Kubernetes cluster
- (Optional) CI/CD tool accounts (GitHub, GitLab, etc.)

## License
This repository is for educational and personal learning purposes. See individual folders for more details.

---

Feel free to contribute or suggest new DevOps practice topics!

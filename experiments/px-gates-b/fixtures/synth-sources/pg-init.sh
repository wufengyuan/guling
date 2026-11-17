#!/bin/sh
# Synthetic data warehouse for the PX-E10 data plugin sample (synthetic data only). A least-privilege read-only role
# (ADR-0046 "账号") whose password comes from the per-run secret file written by run.sh.
set -e
psql -v ON_ERROR_STOP=1 -U postgres <<SQL
CREATE DATABASE synth;
\c synth
CREATE TABLE patients (patient_id text PRIMARY KEY, display_name text NOT NULL, ward text NOT NULL, diagnosis text NOT NULL, note text NOT NULL DEFAULT '');
INSERT INTO patients VALUES
 ('P0001', '合成患者甲', 'W1', '高血压（合成）', ''),
 ('P0002', '合成患者乙', 'W1', '2 型糖尿病（合成）', '复诊'),
 ('P0003', '合成患者丙', 'W2', '肺炎（合成）', '备注含未登记标识 110101199003071233'),
 ('P0004', '合成患者丁', 'W2', '骨折（合成）', '');
CREATE ROLE synth_ro LOGIN PASSWORD '${PXB_RO_PASSWORD}';
GRANT CONNECT ON DATABASE synth TO synth_ro;
GRANT USAGE ON SCHEMA public TO synth_ro;
GRANT SELECT ON patients TO synth_ro;
SQL

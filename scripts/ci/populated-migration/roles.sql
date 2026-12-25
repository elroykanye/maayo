\set ON_ERROR_STOP on
CREATE ROLE fixture_owner LOGIN PASSWORD 'fixture-owner';
CREATE ROLE fixture_writer LOGIN PASSWORD 'fixture-writer';
CREATE ROLE fixture_reader LOGIN PASSWORD 'fixture-reader';
CREATE DATABASE maayo_synthetic OWNER fixture_owner TEMPLATE template0
    ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C';
REVOKE CONNECT, TEMPORARY ON DATABASE maayo_synthetic FROM PUBLIC;
GRANT CONNECT ON DATABASE maayo_synthetic TO fixture_writer, fixture_reader;

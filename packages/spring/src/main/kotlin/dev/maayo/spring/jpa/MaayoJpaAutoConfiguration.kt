package dev.maayo.spring.jpa

import com.fasterxml.jackson.databind.ObjectMapper
import dev.maayo.spring.MaayoRepository
import dev.maayo.spring.replay.MaayoReplayClock
import jakarta.persistence.EntityManagerFactory
import org.springframework.beans.factory.annotation.Qualifier
import org.springframework.boot.autoconfigure.AutoConfiguration
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean
import org.springframework.boot.autoconfigure.domain.EntityScan
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.config.EnableJpaRepositories
import org.springframework.transaction.PlatformTransactionManager

@AutoConfiguration
@ConditionalOnClass(JpaRepository::class)
@EnableJpaRepositories(basePackageClasses = [MaayoMutationJpaRepository::class])
@EntityScan(basePackageClasses = [MaayoMutationRecord::class])
class MaayoJpaAutoConfiguration {

    @Configuration(proxyBeanMethods = false)
    @ConditionalOnMissingBean(MaayoRepository::class)
    @EntityScan(basePackageClasses = [MaayoReplayClock::class])
    class OrderedRepositoryConfiguration {
        @Bean
        fun maayoRepository(
            jpa: MaayoMutationJpaRepository,
            mapper: ObjectMapper,
            @Qualifier("entityManagerFactory") entityManagerFactory: EntityManagerFactory,
            @Qualifier("transactionManager") transactionManager: PlatformTransactionManager,
        ): MaayoRepository = JpaMaayoRepository(jpa, mapper, entityManagerFactory, transactionManager)
    }
}
